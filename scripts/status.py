"""Read-only hf-share status. No fetch, checkout, credential dumps, or deploys."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
GIT_ENV = dict(os.environ, GIT_OPTIONAL_LOCKS='0', GIT_NO_LAZY_FETCH='1', GIT_TERMINAL_PROMPT='0')
SHA = re.compile(r'[a-fA-F0-9]{40}')
REPOS = (('hf-share', '.'), ('icloud-hme', 'private/icloud-hme'),
         ('cloudspace-netcollect', 'private/cloudspace-netcollect'))
COMPONENTS = ('fusionsearch-mcp', 'clawemail', 'cloudspace')


def run(command, timeout, env=None):
    try:
        result = subprocess.run(command, capture_output=True, text=True, encoding='utf-8',
                                errors='replace', timeout=timeout, env=env, check=False)
    except FileNotFoundError:
        return None, 'TOOL_MISSING'
    except subprocess.TimeoutExpired:
        return None, 'TIMEOUT'
    except OSError:
        return None, 'UNAVAILABLE'
    if result.returncode:
        error = result.stderr.lower()
        if 'auth login' in error or 'authentication' in error or 'http 401' in error:
            return None, 'AUTH_UNAVAILABLE'
        if 'http 403' in error:
            return None, 'ACCESS_DENIED'
        if 'http 404' in error:
            return None, 'NOT_FOUND_OR_NOT_VISIBLE'
        return None, 'UNAVAILABLE'
    return result.stdout, None


def git(path, *args):
    return run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', str(path), *args], 6, GIT_ENV)[0]


def sha(value):
    return value.lower() if isinstance(value, str) and SHA.fullmatch(value) else None


def ref(path, name):
    return sha((git(path, 'rev-parse', '--verify', name + '^{commit}') or '').strip())


def counts(path, left, right):
    text = git(path, 'rev-list', '--left-right', '--count', f'{left}...{right}')
    if text is None:
        return None
    fields = text.split()
    return dict(zip(('ahead', 'behind'), map(int, fields))) if len(fields) == 2 and all(s.isdecimal() for s in fields) else None


def local_repo(relative):
    path = ROOT / relative
    top = git(path, 'rev-parse', '--show-toplevel') if path.is_dir() else None
    if not top or Path(top.strip()).resolve() != path.resolve():
        return {'path': relative, 'state': 'REPO_NOT_AVAILABLE'}
    head = ref(path, 'HEAD')
    if not head:
        return {'path': relative, 'state': 'HEAD_UNREADABLE'}
    branch = (git(path, 'symbolic-ref', '--quiet', '--short', 'HEAD') or '').strip() or '(detached)'
    upstream = (git(path, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}') or '').strip() or None
    tracking = counts(path, head, '@{upstream}') if upstream else None
    status = git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all')
    changed = set()
    dirty = None
    if status is not None:
        entries = iter(status.rstrip('\0').split('\0')) if status else iter(())
        dirty = 0
        for entry in entries:
            dirty += 1
            paths = [entry[3:]]
            if 'R' in entry[:2] or 'C' in entry[:2]:
                paths.append(next(entries, ''))
            if relative == '.':
                for filename in paths:
                    parts = filename.split('/')
                    if len(parts) > 2 and parts[0] in ('components', 'public'):
                        changed.add('/'.join(parts[:2]))
    return {'path': relative, 'state': 'READABLE' if dirty is not None else 'STATUS_UNREADABLE',
            'branch': branch, 'head': head, 'upstream': upstream, 'tracking': tracking,
            'dirty': dirty, 'changedComponents': sorted(changed)}


def parse_lock(text):
    # Reuse the existing lock validator without running its command entry point.
    validator = runpy.run_path(str(ROOT / 'scripts' / 'bump-lock.py'))['parse_lock']
    return validator(text)['ICLOUD_HME_SHA']


def local_lock(private):
    path = ROOT / 'private/icloud-hme'
    try:
        pin = parse_lock((ROOT / 'repos.lock').read_text(encoding='utf-8'))
    except (ValueError, OSError, KeyError):
        return {'state': 'LOCK_UNREADABLE', 'warnings': ['LOCK_UNREADABLE']}
    tracked = ref(path, 'refs/remotes/origin/claw-gate') if private.get('head') else None
    comparison = counts(path, private['head'], tracked) if tracked else None
    warnings = []
    if tracked and tracked != pin:
        warnings.append('LOCK_DRIFT')
    if comparison and comparison['ahead'] and private.get('branch') == 'claw-gate':
        warnings.append('UNPUSHED_PRIVATE_COMMIT')
    return {'state': 'CACHED_REF' if tracked else 'TRACKING_REF_UNAVAILABLE',
            'pin': pin, 'cachedClawGate': tracked, 'warnings': warnings}


def github_repo(relative):
    # The remote may contain userinfo; do not emit it, and do not send it to gh.
    origin = (git(ROOT / relative, 'remote', 'get-url', 'origin') or '').strip()
    scp = re.fullmatch(r'git@github\.com:([^\s]+)', origin)
    if scp:
        repo = scp[1]
    else:
        try:
            parsed = urlsplit(origin)
            if parsed.hostname != 'github.com' or parsed.scheme not in ('https', 'ssh'):
                return None
            repo = parsed.path.strip('/')
        except ValueError:
            return None
    if repo.endswith('.git'):
        repo = repo[:-4]
    return repo if re.fullmatch(r'[\w.-]+/[\w.-]+', repo, re.ASCII) else None


def gh_json(endpoint):
    payload, error = run(['gh', 'api', '--hostname', 'github.com', '--method', 'GET', endpoint],
                         15, dict(os.environ, GH_PROMPT_DISABLED='1'))
    if error:
        return None, error
    try:
        data = json.loads(payload)
        return (data, None) if isinstance(data, dict) else (None, 'INVALID_RESPONSE')
    except ValueError:
        return None, 'INVALID_RESPONSE'


def gh_ref(repo, branch):
    if not repo:
        return {'state': 'NO_GITHUB_REMOTE'}
    result, error = gh_json(f'repos/{repo}/commits/{branch}')
    value = sha(result.get('sha')) if result else None
    return {'state': error or ('VERIFIED_REF' if value else 'INVALID_RESPONSE'), 'sha': value}


def gh_run(repo, workflow, branch):
    if not repo:
        return {'state': 'NO_GITHUB_REMOTE'}
    result, error = gh_json(f'repos/{repo}/actions/workflows/{workflow}/runs?branch={branch}&per_page=20')
    if error:
        return {'state': error}
    runs = result.get('workflow_runs')
    if not isinstance(runs, list):
        return {'state': 'INVALID_RESPONSE'}
    if not runs:
        return {'state': 'NO_RUNS'}

    def summary(run):
        return {k: run.get(k) for k in ('id', 'status', 'conclusion', 'created_at', 'updated_at')} | {'headSha': sha(run.get('head_sha'))}

    last_success = next((x for x in runs if x.get('conclusion') == 'success'), None)
    return {'state': 'READABLE', 'latest': summary(runs[0]),
            'lastSuccessful': summary(last_success) if last_success else None}


def remote_pin(repo, main):
    if not repo or not main:
        return None, 'MAIN_UNVERIFIED'
    result, error = gh_json(f'repos/{repo}/contents/repos.lock?ref={main}')
    if error:
        return None, error
    try:
        if result.get('encoding') != 'base64':
            return None, 'INVALID_RESPONSE'
        return parse_lock(base64.b64decode(result['content']).decode('utf-8')), None
    except (KeyError, ValueError, TypeError):
        return None, 'INVALID_LOCK'


def hf_health(url):
    try:
        with urlopen(Request(url, headers={'Accept': 'application/json', 'Cache-Control': 'no-cache'}), timeout=10) as response:
            http = response.status
            payload = json.loads(response.read(65536))
    except HTTPError as error:
        return {'state': 'ACCESS_DENIED' if error.code in (401, 403) else 'UNREACHABLE', 'http': error.code}
    except (URLError, TimeoutError, OSError):
        return {'state': 'UNREACHABLE'}
    except ValueError:
        return {'state': 'INVALID_RESPONSE'}
    if not isinstance(payload, dict) or payload.get('status') != 'ok':
        return {'state': 'INVALID_RESPONSE', 'http': http}
    stamp = payload.get('build')
    if not isinstance(stamp, dict):
        return {'state': 'LEGACY_NO_STAMP', 'http': http}
    build = {'gitSha': sha(stamp.get('gitSha')), 'icloudHmeSha': sha(stamp.get('icloudHmeSha'))}
    timestamp = stamp.get('builtAt')
    build['builtAt'] = timestamp if isinstance(timestamp, str) and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', timestamp) else None
    return {'state': 'STAMPED' if build['gitSha'] else 'UNSTAMPED_BUILD', 'http': http, 'build': build}


def upstream_state(repo, branch_state):
    remote = branch_state.get('sha')
    if not remote or not repo.get('head'):
        return
    path = ROOT / repo['path']
    cut = counts(path, repo['head'], remote) if repo['head'] != remote else {'ahead': 0, 'behind': 0}
    branch_state['localComparison'] = cut
    branch_state['distanceKnown'] = cut is not None


def online_check(local, lock, url):
    main_repo, private_repo, data_repo = (github_repo(relative) for _, relative in REPOS)
    with ThreadPoolExecutor(max_workers=6) as pool:
        main_f = pool.submit(gh_ref, main_repo, 'main')
        private_f = pool.submit(gh_ref, private_repo, 'claw-gate')
        data_f = pool.submit(gh_ref, data_repo, 'main')
        ci_f = pool.submit(gh_run, main_repo, 'docker-image.yml', 'main')
        data_ci_f = pool.submit(gh_run, data_repo, 'netcollect.yml', 'main')
        live_f = pool.submit(hf_health, url)
        main = main_f.result()
        private = private_f.result()
        data = data_f.result()
        ci = ci_f.result()
        data_ci = data_ci_f.result()
        live = live_f.result()
    for key, state in (('hf-share', main), ('icloud-hme', private), ('cloudspace-netcollect', data)):
        upstream_state(local[key], state)
    pin, pin_error = remote_pin(main_repo, main.get('sha'))
    track = private.get('sha')
    lock['githubClawGate'] = track
    lock['githubMainPin'] = pin
    lock['githubMainPinError'] = pin_error
    if track and pin and track != pin:
        lock['warnings'].append('GITHUB_LOCK_DRIFT')
    cached = local['hf-share'].get('head') and ref(ROOT, 'refs/remotes/origin/main')
    ci['cachedOriginMain'] = cached
    last_ok = (ci.get('lastSuccessful') or {}).get('headSha')
    tip = main.get('sha')
    ci['comparison'] = ('BUILD_MATCHES_MAIN' if tip == last_ok else 'BUILD_DIFFERS_FROM_MAIN') if tip and last_ok else 'UNVERIFIED'
    if live['state'] == 'STAMPED':
        build = live['build']
        if not tip:
            live['state'] = 'GITHUB_MAIN_UNVERIFIED'
        elif build['gitSha'] != tip:
            base = git(ROOT, 'merge-base', build['gitSha'], tip)
            live['state'] = 'DRIFT_BEHIND_GITHUB' if base and base.strip() == build['gitSha'] else 'DIFFERS_FROM_GITHUB'
        elif pin is None or build['icloudHmeSha'] is None:
            live['state'] = 'PRIVATE_PIN_UNVERIFIED'
        elif build['icloudHmeSha'] != pin:
            live['state'] = 'PRIVATE_PIN_MISMATCH'
        else:
            live['state'] = 'IN_SYNC'
    return {'refs': {'hf-share': main, 'icloud-hme': private, 'cloudspace-netcollect': data},
            'containerBuild': ci, 'netcollect': data_ci, 'hfRuntime': live}


def mindkit_check():
    result = {'state': 'NOT_INSTALLED', 'taskLastUpdated': None}
    try:
        task = (ROOT / 'TASK.md').read_text(encoding='utf-8')
        match = re.search(r'^last_updated:[ \t]*(\d{4}-\d{2}-\d{2})[ \t]*$', task, re.MULTILINE)
        result['taskLastUpdated'] = match[1] if match else None
    except (OSError, UnicodeError):
        pass
    scripts = Path.home() / '.claude' / 'skills' / 'mindkit' / 'mindfile' / 'scripts'
    guard, map_tool = (scripts / name for name in ('mindfile_guard.py', 'gen_project_map.py'))
    if not guard.is_file() or not map_tool.is_file():
        return result

    def probe(script, args, timeout, valid_codes):
        try:
            proc = subprocess.run([sys.executable, '-B', str(script), *args],
                                  cwd=ROOT, capture_output=True, text=True,
                                  encoding='utf-8', timeout=timeout, check=False)
            if proc.returncode not in valid_codes:
                return {}
            payload = json.loads(proc.stdout)
            return payload if isinstance(payload, dict) else {}
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return {}

    boundary = probe(guard, ['verify', str(ROOT)], 10, (0,))
    project_map = probe(map_tool, [str(ROOT), '--check'], 15, (0, 1))
    confidence = boundary.get('root_confidence')
    missing = boundary.get('missing_memory_files')
    warnings = boundary.get('warnings')
    boundary_ok = (boundary.get('write_allowed') is True and confidence == 'high'
                   and boundary.get('is_storage_root') is False and missing == [] and warnings == [])
    map_ok = project_map.get('ok') is True and project_map.get('status') == 'fresh'
    # The status command is advisory: never auto-execute a hint from another tool.
    result.update(state='CHECKED' if boundary and project_map else 'CHECK_UNAVAILABLE',
                  boundary={'ok': boundary_ok, 'writeAllowed': boundary.get('write_allowed'),
                            'rootConfidence': confidence, 'missingFiles': missing,
                            'warningCount': len(warnings) if isinstance(warnings, list) else None},
                  projectMap={'ok': map_ok, 'status': project_map.get('status', 'UNKNOWN'),
                              'refreshHint': project_map.get('regenerate') if not map_ok else None})
    return result


def report(data):
    label = lambda v: v[:7] if isinstance(v, str) else '-'
    print('1  本地仓库（差距基于本地缓存的远端引用）')
    for name, row in data['local'].items():
        c = row.get('tracking')
        distance = f"+{c['ahead']}/-{c['behind']}" if c else '未知'
        print(f"   {name:22} {row.get('branch', '-'):18} {label(row.get('head')):7} "
              f"改动={row.get('dirty', '-')} 差距={distance} {row['state']}")
        if row.get('changedComponents'):
            print('      改动组件：' + ', '.join(row['changedComponents']))
    lock = data['privateLock']
    print(f"2  iCloud 私仓锁：本地锁 {label(lock.get('pin'))} / 本地缓存 {label(lock.get('cachedClawGate'))}")
    if 'githubClawGate' in lock:
        print(f"   GitHub 总仓锁 {label(lock.get('githubMainPin'))} / GitHub 私仓 {label(lock.get('githubClawGate'))}")
    print('   ' + (', '.join(lock['warnings']) or lock['state']))
    if data['online'] is None:
        print('3–4  未联网；加 --online 查询 GitHub 与 HF。')
    else:
        online = data['online']
        build, runtime = online['containerBuild'], online['hfRuntime']
        latest, last_success = build.get('latest') or {}, build.get('lastSuccessful') or {}
        print(f"3  GitHub 构建：{build['state']} {latest.get('conclusion') or latest.get('status') or ''} "
              f"最近成功 {label(last_success.get('headSha'))}；{build['comparison']}（不是镜像仓库回读）")
        for name, info in online['refs'].items():
            c = info.get('localComparison')
            comparison = f" +{c['ahead']}/-{c['behind']}" if c else ' 差距未知'
            print(f"   GitHub {name:22} {label(info.get('sha'))} {info['state']}{comparison}")
        net = online['netcollect']
        net_last = net.get('latest') or {}
        print(f"   旁路任务：{net['state']} {net_last.get('conclusion') or net_last.get('status') or ''} {net_last.get('updated_at') or ''}")
        stamp = runtime.get('build') or {}
        print(f"4  HF 实际运行：{runtime['state']}；总仓 {label(stamp.get('gitSha'))} / 私仓 {label(stamp.get('icloudHmeSha'))} / {stamp.get('builtAt') or '-'}")
    mindkit = data['mindkit']
    boundary = mindkit.get('boundary', {})
    project_map = mindkit.get('projectMap', {})
    print(f"5  Mindkit 记忆与地图：{mindkit['state']}；边界={'OK' if boundary.get('ok') else '未确认'}"
          f"；地图={project_map.get('status', '未知')}；任务更新={mindkit['taskLastUpdated'] or '未登记'}")
    if project_map.get('refreshHint'):
        print(f"   地图刷新提示：{project_map['refreshHint']}")
    missing = [name for name, exists in data['guides'].items() if not exists]
    found = len(data['guides']) - len(missing)
    print(f"   项目入门指南：{found}/{len(data['guides'])}" + ('，缺少 ' + ', '.join(missing) if missing else '，齐全'))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--online', action='store_true', help='read GitHub and Hugging Face')
    parser.add_argument('--json', action='store_true', help='machine-readable output')
    parser.add_argument('--strict', action='store_true', help='fail on dirty, drift, missing or unverifiable checks')
    parser.add_argument('--hf-url', default='https://alphaeee-claw.hf.space', help='HF Space HTTPS base URL')
    args = parser.parse_args(argv)
    if args.online:
        try:
            base = urlsplit(args.hf_url)
            if (base.scheme != 'https' or not base.hostname or base.username or base.password
                    or base.query or base.fragment or base.path not in ('', '/')):
                raise ValueError
            health_url = urlunsplit((base.scheme, base.netloc, '/health', '', ''))
        except ValueError:
            parser.error('--hf-url must be a bare HTTPS origin without credentials')
    local = {name: local_repo(relative) for name, relative in REPOS}
    lock = local_lock(local['icloud-hme'])
    guides = ('AGENTS.md', *(f'components/{c}/AGENTS.md' for c in COMPONENTS),
              *(f'{p}/AGENTS.md' for _, p in REPOS[1:]))
    data = {'local': local, 'privateLock': lock,
            'guides': {g: (ROOT / g).is_file() for g in guides},
            'mindkit': mindkit_check(),
            'online': online_check(local, lock, health_url) if args.online else None}
    if args.json:
        print(json.dumps(data, ensure_ascii=True, indent=2))
    else:
        report(data)
    if local['hf-share']['state'] != 'READABLE' or lock['state'] == 'LOCK_UNREADABLE':
        return 2
    if args.strict:
        local_bad = any(r['state'] != 'READABLE' or r.get('dirty') != 0
                        or r.get('tracking') != {'ahead': 0, 'behind': 0} for r in local.values())
        o = data['online']
        online_bad = o and (o['hfRuntime']['state'] != 'IN_SYNC'
                            or o['containerBuild']['comparison'] != 'BUILD_MATCHES_MAIN'
                            or (o['containerBuild'].get('latest') or {}).get('conclusion') != 'success'
                            or (o['netcollect'].get('latest') or {}).get('conclusion') != 'success'
                            or any(x.get('localComparison') != {'ahead': 0, 'behind': 0} for x in o['refs'].values()))
        mk = data['mindkit']
        mindkit_bad = mk['state'] != 'NOT_INSTALLED' and (mk['state'] != 'CHECKED'
                       or not mk['boundary']['ok'] or not mk['projectMap']['ok'])
        if local_bad or online_bad or mindkit_bad or lock['warnings'] or lock['state'] != 'CACHED_REF' or not all(data['guides'].values()):
            return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
