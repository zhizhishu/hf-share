"""Read-only hf-share status. No fetch, checkout, credential dumps, or deploys.

Scope guard: this script compares git refs, ``repos.lock`` text, workflow conclusions
and the HF ``/health`` version stamp.  It never reads GHCR manifest digests, auth
behaviour, data persistence/restore, or the netcollect gist.  A green run therefore
means "version alignment passed" only -- it is NOT a digest/auth/recovery acceptance
and must never be quoted as one.

Profiles:
  local   (default) human dashboard.  ``--strict`` stays comprehensive: every local
          repo, the private local checkout, netcollect and every online check
          participate.  Gitignored local guides are displayed but never block.
  release release gate.  Only product-required checks block: ``repos.lock`` text,
          the private pin's GitHub ancestry, the build/CI conclusion and the HF
          version stamp.  Peripheral netcollect, gitignored local guides, the private
          local checkout and optional local tools (mindfile guard / project-map
          generator) are printed but never block.  The release profile implies strict
          exit semantics, so "gate red but exit 0" cannot happen.  An offline release
          run therefore exits 1: the five product checks are UNAVAILABLE (not
          skipped) until ``--online`` supplies GitHub/HF facts.

Repository identity: a fixed documented mapping (``DEFAULT_SLUGS``:
``zhizhishu/hf-share``, ``zhizhishu/icloud-hme``, ``zhizhishu/cloudspace-netcollect``),
overridable with ``--repo-slug NAME=OWNER/REPO``.  The checked-out repo (hf-share) follows
its own local ``origin`` so a fork checks itself; the private repos never read their
gitignored checkout, and no README/Dockerfile prose is scanned, so a doc edit cannot
silently retarget a gate.  Resolved identities are emitted in JSON even offline.

Private pin rule: the pin is accepted when GitHub's ``compare/{pin}...claw-gate``
shows it as an ancestor (or the exact tip).  An intentionally older pin is drift, not
an error; tip equality is never required.  This dashboard reports ancestry
reachability only -- it does not run private CI acceptance.  The local cached ref vs
the remote pin is a dashboard field: it never blocks, it is not an acceptance, and
when offline it is explicitly reported as not compared.

Optional local capabilities are always named in the output.  ``SKIP`` /
``NOT_INSTALLED`` are not a pass: they carry ``countsAsPass: false`` and never enter
the strict verdict.  The aggregate mindfile state is ``DEGRADED`` when a tool ran but
its verdict is advisory (stale map / unconfirmed boundary), and never ``OK`` for a
malformed payload.
"""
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
PROFILES = ('local', 'release')
REPO_NAMES = tuple(name for name, _ in REPOS)
# Documented default identities (README.md:3,23-24 and Dockerfile:142).  No prose/regex scanning:
# a doc edit must never silently retarget a gate.  Override with --repo-slug NAME=OWNER/REPO.
DEFAULT_SLUGS = {'hf-share': 'zhizhishu/hf-share',
                 'icloud-hme': 'zhizhishu/icloud-hme',
                 'cloudspace-netcollect': 'zhizhishu/cloudspace-netcollect'}
MIND_SCRIPTS = Path.home() / '.claude' / 'skills' / 'mindfile' / 'scripts'
MIND_GUARD = MIND_SCRIPTS / 'mindfile_guard.py'
MIND_MAP = MIND_SCRIPTS / 'gen_project_map.py'
# Exact payload shape the read-only guard probe must return; anything else is malformed, never OK.
GUARD_SCHEMA = {'write_allowed': bool, 'is_storage_root': bool, 'root_confidence': str,
                'missing_memory_files': list, 'warnings': list}
# States that mean "the fact could not be read", not "the fact is wrong".
GH_UNAVAILABLE = frozenset({'TOOL_MISSING', 'AUTH_UNAVAILABLE', 'ACCESS_DENIED', 'UNAVAILABLE',
                            'TIMEOUT', 'INVALID_RESPONSE', 'NO_GITHUB_REMOTE', 'MAIN_UNVERIFIED',
                            'BASE_UNVERIFIED', 'UNVERIFIED'})
HF_UNAVAILABLE = frozenset({'UNREACHABLE', 'ACCESS_DENIED', 'INVALID_RESPONSE', 'LEGACY_NO_STAMP',
                            'UNSTAMPED_BUILD', 'GITHUB_MAIN_UNVERIFIED', 'PRIVATE_PIN_UNVERIFIED'})
SCOPE = {
    'proves': ['git ref 对齐（本地缓存 vs GitHub）',
               'repos.lock 的 pin 是 GitHub 私仓 claw-gate 的祖先或 tip（GET compare）',
               '主仓最近一次 docker-image.yml 结论与 head SHA',
               'HF /health 版本戳与总仓/私仓 SHA'],
    'doesNotProve': ['GHCR manifest digest 身份（不回读 digest）',
                     '私库受信 CI 验收（本脚本只看祖先可达性，不看私库测试结论）',
                     '鉴权（面板 / 封面 / 出口 / iCloud 引擎 gate）',
                     '数据持久化与备份恢复',
                     '容器内子服务 8080/3100/7861/8081 可用性',
                     'netcollect 数据新鲜度（release 判据之外，仅旁路告警）'],
}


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


def resolve_slugs(overrides):
    """Explicit --repo-slug > documented default; only the checked-out repo follows its own origin.

    hf-share uses the local origin when it parses as a GitHub slug, so a fork checks itself;
    the private repos never read their gitignored checkout, and no README/Dockerfile prose is
    scanned, so documentation edits cannot silently retarget a gate.
    """
    slugs = dict(DEFAULT_SLUGS)
    own = github_repo('.')
    if own:
        slugs['hf-share'] = own
    slugs.update(overrides)
    return slugs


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


def gh_compare(repo, base, head):
    """Ancestry of ``base`` (the locked pin) inside ``head`` (the deploy branch).

    One GET, no CI run lookup: ``ahead``/``identical`` mean the pin is on the branch
    (older pins are drift, not errors); ``behind``/``diverged`` mean wrong ancestry.
    """
    if not repo or not base:
        return {'state': 'BASE_UNVERIFIED'}
    result, error = gh_json(f'repos/{repo}/compare/{base}...{head}')
    if error:
        return {'state': error}
    status = result.get('status')
    if status not in ('ahead', 'behind', 'diverged', 'identical'):
        return {'state': 'INVALID_RESPONSE'}
    return {'state': 'READABLE', 'status': status,
            'aheadBy': result.get('ahead_by') if isinstance(result.get('ahead_by'), int) else None,
            'behindBy': result.get('behind_by') if isinstance(result.get('behind_by'), int) else None}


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


def online_check(local, lock, url, slugs):
    main_repo, private_repo, data_repo = (slugs[name] for name, _ in REPOS)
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
    # Ancestry (not tip equality) decides the pin: an older valid pin is drift, not an error.
    ancestry = gh_compare(private_repo, pin, 'claw-gate') if pin else {'state': pin_error or 'BASE_UNVERIFIED'}
    lock['githubPinAncestry'] = ancestry
    if track and pin and track != pin and ancestry.get('status') == 'ahead':
        lock['warnings'].append('GITHUB_PIN_DRIFT')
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


def optional_probe(script, args, timeout, valid_codes):
    """Run a read-only local helper; None means "could not get a verdict"."""
    try:
        proc = subprocess.run([sys.executable, '-B', str(script), *args], cwd=ROOT, capture_output=True,
                              text=True, encoding='utf-8', errors='replace', timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode not in valid_codes:
        return None
    try:
        payload = json.loads(proc.stdout)
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def task_last_updated():
    try:
        task = (ROOT / 'TASK.md').read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        return None
    match = re.search(r'^last_updated:[ \t]*(\d{4}-\d{2}-\d{2})[ \t]*$', task, re.MULTILINE)
    return match[1] if match else None


def guard_probe():
    """Memory-boundary probe: optional, never passes and never blocks.

    Only the read-only ``verify`` mode is spawned.  ``mindfile_guard.py`` is the write
    gate for project memory, so no state-writing mode (and no ``--apply`` helper) may
    ever be started from a status read; any hint it prints stays advisory.
    """
    base = {'state': 'NOT_INSTALLED', 'required': False, 'countsAsPass': False,
            'reason': 'TOOL_NOT_INSTALLED', 'tool': str(MIND_GUARD), 'boundary': None}
    if not MIND_GUARD.is_file():
        return base
    payload = optional_probe(MIND_GUARD, ['verify', str(ROOT)], 10, (0,))
    if payload is None:
        return base | {'state': 'UNAVAILABLE', 'reason': 'PROBE_UNAVAILABLE'}
    if (not all(isinstance(payload.get(key), kind) for key, kind in GUARD_SCHEMA.items())
            or payload['root_confidence'] not in ('high', 'medium', 'low')
            or not all(isinstance(item, str) for item in payload['missing_memory_files'])
            or not all(isinstance(item, str) for item in payload['warnings'])):
        return base | {'state': 'UNAVAILABLE', 'reason': 'MALFORMED_PAYLOAD'}
    confidence = payload.get('root_confidence')
    missing = payload.get('missing_memory_files')
    warnings = payload.get('warnings')
    boundary_ok = (payload.get('write_allowed') is True and confidence == 'high'
                   and payload.get('is_storage_root') is False and missing == [] and warnings == [])
    return base | {'state': 'OK', 'reason': None,
                   'boundary': {'ok': boundary_ok, 'writeAllowed': payload.get('write_allowed'),
                                'rootConfidence': confidence, 'missingFiles': missing,
                                'warningCount': len(warnings) if isinstance(warnings, list) else None,
                                'isStorageRoot': payload.get('is_storage_root')}}


def map_probe():
    """Project-map probe: optional, independent of the guard, never blocks.

    The installed mindfile skill ships no generator, so a missing tool is reported as
    ``NOT_INSTALLED`` (never OK).  Freshness of an existing PROJECT_MAP.md is not
    judged without a generator; only its presence is reported.
    """
    mark = (ROOT / 'PROJECT_MAP.md').is_file()
    base = {'state': 'NOT_INSTALLED', 'required': False, 'countsAsPass': False,
            'reason': 'GENERATOR_NOT_INSTALLED', 'tool': str(MIND_MAP),
            'projectMapPresent': mark, 'refreshHint': None}
    if not MIND_MAP.is_file():
        return base
    payload = optional_probe(MIND_MAP, [str(ROOT), '--check'], 15, (0, 1))
    if payload is None:
        return base | {'state': 'UNAVAILABLE', 'reason': 'PROBE_UNAVAILABLE'}
    if not isinstance(payload.get('ok'), bool) or payload.get('status') not in ('fresh', 'stale'):
        return base | {'state': 'UNAVAILABLE', 'reason': 'MALFORMED_PAYLOAD'}
    if payload['ok'] is True and payload['status'] == 'fresh':
        return base | {'state': 'OK', 'reason': None}
    if payload.get('status') == 'stale':
        return base | {'state': 'STALE', 'reason': 'STALE',
                       'refreshHint': payload.get('regenerate')}  # advisory only, never executed
    return base | {'state': 'UNAVAILABLE', 'reason': 'MALFORMED_PAYLOAD'}


def mindfile_check():
    guard, project_map = guard_probe(), map_probe()
    states = (guard['state'], project_map['state'])
    boundary_ok = (guard.get('boundary') or {}).get('ok') is True
    if 'UNAVAILABLE' in states:
        state, advisory = 'UNAVAILABLE', False
    elif all(item == 'NOT_INSTALLED' for item in states):
        state, advisory = 'NOT_INSTALLED', False
    elif 'NOT_INSTALLED' in states:
        state, advisory = 'PARTIAL', True
    elif project_map['state'] == 'STALE' or not boundary_ok:
        state, advisory = 'DEGRADED', True
    else:
        state, advisory = 'OK', False
    return {'state': state, 'advisory': advisory, 'required': False,
            'countsAsPass': state == 'OK', 'strictImpact': 'none',
            'taskLastUpdated': task_last_updated(),
            'note': 'DEGRADED/PARTIAL 为提示态；SKIP/NOT_INSTALLED 不等于通过；可选本机能力不进严格判据。',
            'guard': guard, 'map': project_map}


def guides_check(profile):
    guides = ('AGENTS.md', *(f'components/{c}/AGENTS.md' for c in COMPONENTS),
              *(f'{p}/AGENTS.md' for _, p in REPOS[1:]))
    present = {name: (ROOT / name).is_file() for name in guides}
    missing = [name for name, exists in present.items() if not exists]
    common = {'total': len(present), 'present': present, 'missing': missing}
    if profile == 'release':
        return common | {'state': 'SKIP', 'required': False, 'countsAsPass': False,
                         'reason': 'GITIGNORED_LOCAL_ONLY'}
    # Gitignored local guides never block a gate: present ones stay visible, missing ones are
    # reported as SKIP/NOT_INSTALLED rather than a fake pass or a fake failure.
    if not missing:
        return common | {'state': 'OK', 'required': False, 'countsAsPass': True, 'reason': None}
    absent = len(missing) == len(present)
    return common | {'state': 'NOT_INSTALLED' if absent else 'SKIP', 'required': False,
                     'countsAsPass': False,
                     'reason': 'LOCAL_GUIDES_ABSENT' if absent else 'LOCAL_GUIDES_INCOMPLETE'}


def _check(name, state, detail, blocks):
    return {'check': name, 'state': state, 'blocks': blocks, 'detail': detail}


def _local_clean(local):
    bad = [f"{name}:{row.get('state')}" for name, row in local.items()
           if row.get('state') != 'READABLE' or row.get('dirty') != 0
           or row.get('tracking') != {'ahead': 0, 'behind': 0}]
    return ('FAIL', '脏/不可读/未与上游对齐：' + ', '.join(bad)) if bad else ('PASS', '本地三仓 clean 且与上游同步')


def _refs_state(refs, keys):
    if all(refs[k].get('state') == 'VERIFIED_REF' for k in keys):
        return 'PASS'
    if any(refs[k].get('state') in GH_UNAVAILABLE for k in keys):
        return 'UNAVAILABLE'
    return 'FAIL'


def _refs_detail(refs, keys):
    return ', '.join(f"{k}={refs[k].get('state')}" for k in keys)


def gate_result(data, profile, strict):
    """Split checks into blocking (required) and advisory (optional) per profile.

    Required items are only PASS / FAIL / UNAVAILABLE -- a SKIP can never satisfy a
    gate.  Unavailable product facts fail a release gate instead of degrading to an
    optional note.
    """
    release = profile == 'release'
    lock, online, guides, mind = data['privateLock'], data['online'], data['guides'], data['mindfile']
    required, optional = [], []
    lock_state = lock.get('state')

    if lock_state == 'LOCK_UNREADABLE' or not lock.get('pin'):
        required.append(_check('lock.parse', 'FAIL', 'repos.lock 不可解析', True))
    else:
        required.append(_check('lock.parse', 'PASS', f"repos.lock 锁定 {lock['pin'][:7]}", True))

    local_state, local_detail = _local_clean(data['local'])
    cached = lock_state == 'CACHED_REF'
    unpushed = [w for w in (lock.get('warnings') or []) if w == 'UNPUSHED_PRIVATE_COMMIT']
    cached_drift = [w for w in (lock.get('warnings') or []) if w == 'LOCK_DRIFT']
    ancestry = lock.get('githubPinAncestry') or {}
    local_items = [
        _check('local.repos.clean', local_state, local_detail, not release),
        _check('lock.cachedRef', 'PASS' if cached else 'FAIL',
               '本机 origin/claw-gate 缓存可读' if cached else f'本机私仓缓存不可用（{lock_state}）', not release),
        _check('lock.localWarnings', 'FAIL' if unpushed else 'PASS',
               ', '.join(unpushed) or '无未推送私仓提交', not release),
    ]
    (optional if release else required).extend(local_items)
    # Local cached ref vs remote pin is dashboard scope only: it never blocks and is never an
    # acceptance.  Offline it is not compared at all, and that non-comparison is shown, not hidden.
    if online is None:
        optional.append(_check('lock.localVsRemotePin', 'SKIP',
                               '未联网：本地缓存与远端 pin 未比较（本地看板，不构成验收）', False))
    elif not cached_drift:
        optional.append(_check('lock.localVsRemotePin', 'PASS', '本地缓存与远端 pin 一致（看板）', False))
    else:
        optional.append(_check('lock.localVsRemotePin', 'DRIFT',
                               '本机缓存落后 pin，远端祖先已确认（看板，不参与门禁）'
                               if ancestry.get('status') in ('ahead', 'identical')
                               else '本机缓存与 pin 不同（看板，不参与门禁）', False))

    optional.append(_check('guides.present', guides.get('state', 'SKIP'),
                           '本地指南齐全（不参与判据）' if guides.get('state') == 'OK'
                           else f"gitignored 本地指南不参与判据（{guides.get('reason')}）", False))

    optional.append(_check('mindfile.guard', mind['guard']['state'] + (
        '（边界=OK）' if (mind['guard'].get('boundary') or {}).get('ok') else ''), '可选本机能力，不参与判据', False))
    optional.append(_check('mindfile.map', mind['map']['state'], '可选本机能力，不参与判据', False))

    product = ('github.refs', 'lock.githubPin', 'ci.buildMatchesMain', 'ci.latestSuccess', 'runtime.versionInSync')
    if online is None:
        if release:
            for name in product:
                required.append(_check(name, 'UNAVAILABLE', '未联网：--profile release 需要 --online', True))
        else:
            optional.append(_check('online.notRequested', 'SKIP', '未加 --online，联网检查未执行', False))
    else:
        refs = online['refs']
        if release:
            keys = ('hf-share', 'icloud-hme')
            required.append(_check('github.refs', _refs_state(refs, keys), _refs_detail(refs, keys), True))
        else:
            keys = ('hf-share', 'icloud-hme', 'cloudspace-netcollect')
            comparison_ok = all(refs[k].get('localComparison') == {'ahead': 0, 'behind': 0} for k in keys)
            state = _refs_state(refs, keys) if comparison_ok else 'FAIL'
            required.append(_check('github.refs', state, _refs_detail(refs, keys), True))

        pin, pin_error = lock.get('githubMainPin'), lock.get('githubMainPinError')
        track = lock.get('githubClawGate')
        astate, astatus = ancestry.get('state'), ancestry.get('status')
        if astate == 'READABLE' and astatus == 'ahead':
            required.append(_check('lock.githubPin', 'PASS',
                                   f"pin {str(pin)[:7]} 是 claw-gate {str(track)[:7]} 的祖先（落后 {ancestry.get('aheadBy')}，允许钉旧版）", True))
        elif astate == 'READABLE' and astatus == 'identical':
            required.append(_check('lock.githubPin', 'PASS', f'pin {str(pin)[:7]} 就是 claw-gate tip', True))
        elif astate == 'READABLE':
            required.append(_check('lock.githubPin', 'FAIL',
                                   f'pin 不在 claw-gate 祖先链（compare={astatus}）', True))
        elif astate in GH_UNAVAILABLE or astate is None:
            required.append(_check('lock.githubPin', 'UNAVAILABLE',
                                   f'祖先关系不可核对（{astate or pin_error or "PIN_UNREADABLE"}）', True))
        else:
            required.append(_check('lock.githubPin', 'FAIL',
                                   f'pin 不可达/不可见（{astate}）', True))

        build = online['containerBuild']
        comparison = build.get('comparison')
        if comparison == 'BUILD_MATCHES_MAIN':
            state = 'PASS'
        elif build.get('state') != 'READABLE' or comparison in (None, 'UNVERIFIED'):
            state = 'UNAVAILABLE'
        else:
            state = 'FAIL'
        required.append(_check('ci.buildMatchesMain', state,
                               f"{build.get('state')} / {comparison}（不是镜像仓库回读）", True))
        latest = build.get('latest') or {}
        if latest.get('conclusion') == 'success':
            state = 'PASS'
        elif build.get('state') != 'READABLE' or not latest:
            state = 'UNAVAILABLE'
        else:
            state = 'FAIL'
        required.append(_check('ci.latestSuccess', state,
                               f"最近运行 {latest.get('conclusion') or latest.get('status') or build.get('state')}", True))

        runtime = online['hfRuntime']
        rstate = runtime.get('state')
        if rstate == 'IN_SYNC':
            state = 'PASS'
        elif rstate in HF_UNAVAILABLE:
            state = 'UNAVAILABLE'
        else:
            state = 'FAIL'
        required.append(_check('runtime.versionInSync', state, f'HF 版本戳 {rstate}', True))

        net = online['netcollect']
        net_latest = net.get('latest') or {}
        if net_latest.get('conclusion') == 'success':
            net_state = 'PASS'
        elif net.get('state') != 'READABLE':
            net_state = 'UNAVAILABLE'
        else:
            net_state = 'FAIL'
        net_detail = f"旁路任务 {net.get('state')} / {net_latest.get('conclusion') or net_latest.get('status') or '-'}"
        if release:
            optional.append(_check('netcollect.latestSuccess', net_state, net_detail + '（旁路，不阻断发行）', False))
        else:
            required.append(_check('netcollect.latestSuccess', net_state, net_detail, True))

    blocked = [item['check'] for item in required if item['state'] != 'PASS']
    source = 'profile' if release else ('flag' if strict else 'none')
    return {'profile': profile, 'strict': strict, 'strictSource': source, 'passed': not blocked,
            'blockedBy': blocked, 'required': required, 'optional': optional,
            'note': '门禁通过只表示版本对齐；不代表 digest 身份、鉴权或数据恢复验收。'}


def report(data):
    label = lambda v: v[:7] if isinstance(v, str) else '-'
    profile = data['profile']
    gate = data['gate']
    print(f"hf-share 状态看板（profile={profile}）：只证版本对齐，不代表 digest/鉴权/数据恢复验收")
    print('1  本地仓库（差距基于本地缓存的远端引用；release 门不依赖本机检出）')
    for name, row in data['local'].items():
        c = row.get('tracking')
        distance = f"+{c['ahead']}/-{c['behind']}" if c else '未知'
        print(f"   {name:22} {row.get('branch', '-'):18} {label(row.get('head')):7} "
              f"改动={row.get('dirty', '-')} 差距={distance} {row['state']}")
        if row.get('changedComponents'):
            print('      改动组件：' + ', '.join(row['changedComponents']))
    lock = data['privateLock']
    slugs = data.get('slugs') or {}
    print(f"2  iCloud 私仓锁：本地锁 {label(lock.get('pin'))} / 本地缓存 {label(lock.get('cachedClawGate'))}")
    print('   GitHub 身份：' + ' / '.join(f'{name}={slugs.get(name) or "-未解析-"}'
                                        for name, _ in REPOS) + '（--repo-slug 可覆盖）')
    if 'githubClawGate' in lock:
        print(f"   GitHub 总仓锁 {label(lock.get('githubMainPin'))} / GitHub 私仓 {label(lock.get('githubClawGate'))}")
    print('   ' + (', '.join(lock['warnings']) or lock['state']))
    ancestry = lock.get('githubPinAncestry')
    if ancestry:
        if ancestry.get('state') == 'READABLE':
            print(f"   锁祖先关系：{ancestry['status']}（claw-gate 领先 pin {ancestry.get('aheadBy')} 个提交 /"
                  f" pin 领先 claw-gate {ancestry.get('behindBy')} 个；仅祖先可达性，不含私库 CI 验收）")
        else:
            print(f"   锁祖先关系：{ancestry.get('state')}（未证 pin 在 claw-gate 上；不含私库 CI 验收）")
    if data['online'] is None:
        print('   本地缓存 vs 远端 pin：未比较（未联网；看板字段，不是通过）')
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
    mind = data['mindfile']
    guard, project_map = mind.get('guard') or {}, mind.get('map') or {}
    boundary = guard.get('boundary') or {}
    boundary_note = f"（边界={'OK' if boundary.get('ok') else '未确认'}）" if boundary else ''
    map_note = '（存在 PROJECT_MAP.md，未判定新鲜度）' if project_map.get('projectMapPresent') else ''
    print(f"5  Mindfile 本机可选能力：{mind['state']}{'（提示态）' if mind.get('advisory') else ''}"
          f"（不计入严格判据；SKIP/NOT_INSTALLED 不等于通过）")
    print(f"   guard={guard.get('state', '-')}{boundary_note}；map={project_map.get('state', '-')}{map_note}"
          f"；任务更新={mind['taskLastUpdated'] or '未登记'}")
    if project_map.get('refreshHint'):
        print(f"   地图刷新提示（仅提示，脚本不执行）：{project_map['refreshHint']}")
    guides = data['guides']
    missing = guides.get('missing') or []
    found = guides.get('total', 0) - len(missing)
    if guides.get('state') == 'OK':
        print(f"   项目入门指南：{found}/{guides.get('total', 0)}，齐全（不参与判据）")
    else:
        print(f"   项目入门指南：{guides.get('state')}（{guides.get('reason')}；{found}/{guides.get('total', 0)}"
              f"；不参与判据" + ('；缺少 ' + ', '.join(missing) if missing else '') + '）')
    verdict = '通过' if gate['passed'] else '未通过'
    strict_note = f"strict={gate['strict']}（{gate['strictSource']}）"
    print(f"6  门禁：profile={profile} {verdict}；{strict_note}")
    if profile == 'release' and data['online'] is None:
        print('   离线：5 项产品必选为 UNAVAILABLE，release 会 exit 1；加 --online 才可复核。')
    if gate['blockedBy']:
        print('   阻塞项：' + ', '.join(gate['blockedBy']))
    for item in gate['required']:
        print(f"   [必选] {item['check']:26} {item['state']:11} {item['detail']}")
    for item in gate['optional']:
        print(f"   [参考] {item['check']:26} {item['state']:11} {item['detail']}")
    print('   说明：门禁通过只表示版本对齐，不构成 digest/鉴权/数据恢复验收，也不替代 E2E。')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--online', action='store_true', help='read GitHub and Hugging Face')
    parser.add_argument('--json', action='store_true', help='machine-readable output')
    parser.add_argument('--strict', action='store_true',
                        help='exit 1 when a required check does not pass; implied by --profile release')
    parser.add_argument('--profile', choices=PROFILES, default='local',
                        help='local (default): human dashboard, comprehensive strict; '
                             'release: product gate only, peripheral/local-only items never block')
    parser.add_argument('--repo-slug', action='append', default=[], metavar='NAME=OWNER/REPO',
                        help='override a GitHub repo slug (NAME in: ' + ', '.join(REPO_NAMES) + '); '
                             'defaults are the documented zhizhishu/<name> mapping')
    parser.add_argument('--hf-url', default='https://alphaeee-claw.hf.space', help='HF Space HTTPS base URL')
    args = parser.parse_args(argv)
    overrides = {}
    allowed = ', '.join(REPO_NAMES)
    for item in args.repo_slug:
        name, _, slug = item.partition('=')
        if name not in REPO_NAMES or not re.fullmatch(r'[\w.-]+/[\w.-]+', slug, re.ASCII):
            parser.error('--repo-slug must be NAME=OWNER/REPO with NAME in ' + allowed)
        overrides[name] = slug
    slugs = resolve_slugs(overrides)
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
    data = {'profile': args.profile, 'scope': SCOPE, 'slugs': slugs, 'local': local, 'privateLock': lock,
            'guides': guides_check(args.profile),
            'mindfile': mindfile_check(),
            'online': online_check(local, lock, health_url, slugs) if args.online else None}
    strict = args.strict or args.profile == 'release'
    data['gate'] = gate_result(data, args.profile, strict)
    if args.json:
        print(json.dumps(data, ensure_ascii=True, indent=2))
    else:
        report(data)
    if local['hf-share']['state'] != 'READABLE' or lock['state'] == 'LOCK_UNREADABLE':
        return 2
    if strict and not data['gate']['passed']:
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
