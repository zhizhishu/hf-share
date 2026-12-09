// Shared ClawEmail UI contracts for the application shell and modal components.
//
// 这份文件是三路（shell / 列表 / 阅读与弹窗）唯一共用的前端 Props 与行类型契约：
// - 只读依赖两处：`../api` 的既有传输类型、E1 冻结的 `../../../shared/mail-contracts`；
//   绝不反向 import 任何组件，所以组件 owner 可以 `import type { XxxProps } from "../store/types"`
//   而不会产生 Props 循环（types → components 的边恒为零）。
// - 邮件事实以 E1 的 `State` / `Snap` 为准；这里只描述“界面需要什么”，不复制服务端 schema，
//   也不新增 counts / OTP / 索引字段（交叉裁决：面板只有七条路由）。
// - 旧组件原有的 prop 名（`ThreadDetail.mail`、`ComposeModal.replyTarget`、
//   `CommandPalette.onSelectSource` …）保留为兼容字段；带「冻结」注释的是新契约。
// - 身份不全就没有 `mailKey`（E1 `makeMailKey` 返回 null）；`null` 的行只能被选中/查看，
//   不能写状态、不能进 Flow 队列。绝不用主题、下标、0 或账号名补一个键。
import type { MailDetail } from "../api";
import type { DraftSummary, Mode, State } from "../../../shared/mail-contracts";

/* ------------------------------------------------------------------ 来源 / 导航 */

/** One sidebar source row: claw sub-mailboxes, or one php / cf / icloud provider. */
export interface SourceNavItem {
  key: string;
  label: string;
  providerType: "claw" | "php" | "cf" | "icloud";
  domain?: string;
  count: number;
  unread: number;
}

/**
 * “全部邮箱”在侧栏的 key 是空串 `""`，落到范围上就是 `{sourceKey:null,address:null}`。
 * 一个来源下的子邮箱 / 别名是「范围」，不是独立来源，也不是邮件身份。
 */
export const ALL_SOURCES_KEY = "";

/** One mailbox / alias folded under a source (the fold state lives in the Sidebar). */
export interface MailSourceChild {
  id: string;
  label: string;
  /** Full address (or alias local part) shown as the tooltip. */
  address?: string;
  /** 只有“当前选中”的那一个子项为 true。 */
  active?: boolean;
  unread?: number;
}

/** A source row: the shared shape plus the children to fold under it. */
export type MailSourceRow = SourceNavItem & { children?: MailSourceChild[] };

/** 视图范围：两项 null = 全部邮箱。iCloud 别名只是范围条件，不改变 mailKey。 */
export interface MailScope {
  sourceKey: string | null;
  address: string | null;
}

/** `setScope` 入参：允许只给一半（省略等同 null），空串等同 null。 */
export interface MailScopeInput {
  sourceKey?: string | null;
  address?: string | null;
}

/** 九条固定入口（沿用既有联合，顺序由 Sidebar 决定）。 */
export type MailFolder =
  | "inbox"
  | "starred"
  | "snoozed"
  | "todos"
  | "sent"
  | "drafts"
  | "archive"
  | "spam"
  | "trash";

/** 中栏两种模式：普通列表；或一次性 mailKey 快照的逐封处理。 */
export type MailViewMode = "split" | "flow";

export type ListDensity = "card" | "compact";
export type MailFilterTab = "all" | "unread" | "attachments";

/** 只有视觉/行为偏好进本地持久化；邮件已读、星标、稍后、待办、草稿一律以服务端为准。 */
export interface MailPreferences {
  listDensity: ListDensity;
  markReadOnOpen: boolean;
  confirmBeforeTrash: boolean;
  archiveAfterReply: boolean;
}

/** SettingsModal 自己的 Tab 联合（五个页签）；组件 owner 拥有同一份，这里镜像以便 Props 不反向依赖组件。 */
export type SettingsModalTab = "general" | "sources" | "egress" | "ai" | "security";

/**
 * “写邮件”落点（E3 ThreadDetail 已实现的真实请求）：
 * `mode:new` 新写；`reply`/`forward` 带原信目标；`initialBodyText` 把 AI 回复建议当正文种子
 * （不是引用块）。无参 handler 仍可赋给 `onCompose`（少参兼容）。
 */
export interface ComposeRequest {
  mode: "new" | "reply" | "forward";
  target?: ReplyTarget;
  initialBodyText?: string;
}

/** 回复上下文 + 正文种子（E3 ComposeModal 用的交叉类型；ReplyTarget 本身不扩字段）。 */
export type ComposeReplyTarget = ReplyTarget & { initialBodyText?: string };

/* ------------------------------------------------------------------ 行 / 范围 */

/**
 * 打开这行真实邮件的定位信息（`openMail` 用它回到原来源详情，不把摘要当正文）。
 * - claw：本地镜像行的数字 id；
 * - sent：只读已发送窗口的 mailbox + 上游 id（字符串）；
 * - temp：临时源的 providerId + 取信时用的别名 + uid（不同别名同一 uid 不会撞）。
 */
export type MailListRowLocator =
  | { kind: "claw"; id: number }
  | { kind: "sent"; mailbox: string; id: string }
  | { kind: "temp"; providerId: string; alias: string; uid: number };

/**
 * 行摘要里只放真实字段：`subject` 是服务端原文（可能为空串，不使用“(无主题)”这类 UI 文案），
 * `senderName` 是展示名（无姓名时等于地址），`senderRaw` 才是原始 From，首写摘要只用原始值。
 * - `id` 在有稳定键时就是 `mailKey`；无稳定键时只是视图内选中用的临时 id。
 * - `unread` 由调用方从 E1 `State.isRead` 派生（缺省按未读），shellMail 不猜服务端读态。
 * - 附件未知就是 `undefined`，不当“已知没有附件”。
 */
export interface MailListRow {
  id: string;
  mailKey: string | null;
  /** 侧栏来源 key：`claw` / 临时源 `provider.id` / 已发送 `sent`。不是邮件身份。 */
  sourceKey: string;
  /** 收下这封信的邮箱或别名地址（真实字段；不知道就是空串）。 */
  mailbox: string;
  origin: "inbox" | "sent";
  senderName: string;
  senderEmail: string;
  subject: string;
  preview: string;
  /** 已拿到的纯文本（仅供取码/详情兜底；列表不渲染）。 */
  text?: string | null;
  /** UTC 毫秒；来源时间无法解析时为 null（排序放末尾并标“时间未知”）。 */
  receivedAtMs: number | null;
  unread: boolean;
  hasAttachments?: boolean;
  tag?: string;
  locator?: MailListRowLocator;
  /** 原始 From 头文本（不做第二次 RFC 解码）；首写摘要用它，不用展示名。 */
  senderRaw?: string;
  /** 首次写入摘要时的已读事实（`!unread` 的冻结值）；不随之后的读态变化。 */
  initialRead?: boolean;
}

/** 详情数据：原 `MailDetail` 不变，只允许附加可选摘要标记。 */
export type MailDetailData = MailDetail & {
  /** 这份详情对应的稳定键；来源窗口外只有摘要时为 null。 */
  mailKey?: string | null;
  /** 只有摘要、拿不到正文：面板必须显示“仅留摘要”，不得渲染假正文。 */
  summaryOnly?: boolean;
};

/* ------------------------------------------------------------------ 动作（冻结，别新建冲突） */

export interface ReplyTarget {
  from?: string;
  to: string;
  subject: string;
  messageId?: string;
  quoteText?: string;
  replyToKey?: string | null;
}

export type MailActionIntent =
  | { type: "archive" }
  | { type: "trash" }
  | { type: "restore" }
  | { type: "spam" }
  | { type: "inbox" }
  | { type: "star"; value: boolean }
  | { type: "read"; value: boolean }
  | { type: "snooze"; until: number | null }
  | {
      type: "todo";
      todo: { status: "none" | "open" | "done"; title: string; dueAt: number | null };
    };

export type MailActionResult = "applied" | "cancelled" | "failed";
export type OnMailAction = (mailKey: string, intent: MailActionIntent) => Promise<MailActionResult>;

/* ------------------------------------------------------------------ 组件 Props（冻结） */

/**
 * 阅读面（冻结）。P3 独占实现；P2 只按 key 取详情、传权威状态。
 * 旧的 `mail` 仍在：组件取 `detail ?? mail`，所以老调用点不改也不会炸。
 */
export interface ThreadDetailProps {
  /** 冻结：当前正文（可带 summaryOnly 标记）。 */
  detail: MailDetailData | null;
  /** 旧 prop 名兼容（与 detail 同义，优先级低于 detail）。 */
  mail?: MailDetail | null;
  /** 冻结：稳定键；null = 只读窗口/身份不全，不得写状态或进 Flow。 */
  mailKey?: string | null;
  /** 冻结：E1 权威状态；undefined = 尚未写入 overlay（不等于这封信不存在）。 */
  mailState?: State | null;
  onAction?: OnMailAction;
  /** 冻结：写邮件入口，收真实请求（`mode`/`target`/`initialBodyText`）；无参 handler 也兼容。 */
  onCompose?: (request: ComposeRequest) => void;
  onReply?: (target: ReplyTarget) => void;
  onOpenSearch?: () => void;
  onOpenAi?: () => void;
  preferences: MailPreferences;
  lang?: "zh" | "en";
  theme?: "light" | "dark";

  // ---- 旧调用点兼容（名字不变） ----
  loading?: boolean;
  onForward?: (mail: MailDetail) => void;
  onDelete?: (mail: MailDetail) => void;
  onClose?: () => void;
  isOverlay?: boolean;
  adminPassword?: string;
  attachmentHref?: (mail: MailDetail, attachment: MailDetail["attachments"][number]) => string;
  sourceLabel?: string;
  onStatus?: (message: string) => void;
  onError?: (error: unknown) => void;
}

/** 逐封处理（冻结）。P2 只给一次性快照与读取回调，P3 只持游标。 */
export interface FlowViewProps {
  keys: string[];
  resolveItem: (key: string) => MailListRow | null;
  openMail: (key: string) => Promise<MailDetailData | null>;
  getState: (key: string) => State | undefined;
  onAction: OnMailAction;
  onReply: (target: ReplyTarget) => void;
  onExit: () => void;
  lang: "zh" | "en";
  theme: "light" | "dark";
}

/** 写信（冻结新增；旧字段继续可用）。 */
export interface ComposeModalProps {
  // ---- 兼容字段 ----
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultFrom?: string;
  mailboxes: string[];
  replyTarget?: ComposeReplyTarget | null;

  // ---- 冻结新增 ----
  /** 打开已有草稿：只给 draftId，正文由 getDraft 取。 */
  draftId?: string | null;
  /** 冻结新增（组件侧可再带正文种子）：回复草稿指回原信（可空；没有则普通新写）。 */
  replyToKey?: string | null;
  /** 正文种子（AI 回复建议带入），与 replyTarget 上的同名字段等价。 */
  initialBodyText?: string;
  /** `DraftInput.sourceId`；缺省用发件地址（服务端只要求非空，不据此解析账号）。 */
  sourceId?: string;
  /** 保存成功（服务端 ACK 派生摘要）后通知列表/计数。 */
  onDraftSaved?: (draft: DraftSummary) => void;
  onDraftDeleted?: (draftId: string) => void;
  /** 只在“已明确投递”时触发；P2 据偏好自动归档一次。 */
  onSent?: (meta?: { replyToKey?: string | null }) => void;
}

/** 设置（冻结新增；旧字段继续可用）。 */
export interface SettingsModalProps {
  // ---- 兼容字段 ----
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: SettingsModalTab;
  lang: "zh" | "en";
  setLang: (lang: "zh" | "en") => void;
  theme: "light" | "dark";
  setTheme: (theme: "light" | "dark") => void;
  onProvidersChanged?: () => void;

  // ---- 冻结新增 ----
  preferences: MailPreferences;
  onPreferenceChange: <K extends keyof MailPreferences>(key: K, value: MailPreferences[K]) => void;
  persistenceMode?: Mode;
}

/** 左栏（冻结）：`view` 是当前文件夹，全部源 key 为空串。 */
export interface SidebarProps {
  view: MailFolder;
  onNavigate: (folder: MailFolder) => void;
  sources: MailSourceRow[];
  /** 当前来源 key；`""` = 全部邮箱（Scope 两项 null）。 */
  activeSource: string;
  onSelectSource: (key: string) => void;
  onSelectChild?: (key: string, child: MailSourceChild) => void;
  onNewMailbox: (sourceKey: string) => void;
  /** 底栏“+ 添加邮箱/源”：回到现有源管理入口，不新写开户表单。 */
  onAddSource?: () => void;
  /**
   * 组件侧接受开放的 tab 字符串（内部再判合法值）；App 打开设置时按该值定位 tab。
   * SettingsModal 自己的联合仍是 `SettingsModalTab`，两者不互相反向依赖。
   */
  onOpenSettings: (tab?: string) => void;
  onOpenListeners: () => void;
  onLogout: () => void;
  /** 手机 / <964px：侧栏抽屉。 */
  mobileOpen?: boolean;
  onMobileOpenChange?: (open: boolean) => void;
  /** 只写“已加载且已知”的计数；缺席 = 不知道（不显示 0，也不拿页长冒充总数）。 */
  counts?: Partial<Record<MailFolder, number>>;
  onCollapse: () => void;
  /** 已连接的顶层来源数（同一源的别名仍算一个；离线不是删除）。 */
  sourceCount: number;

  // ---- 旧调用点兼容（名字不变；counts/sourceCount/onCollapse 是他们的替代） ----
  inboxUnread?: number;
  sentCount?: number;
  theme?: "light" | "dark" | "system";
  onToggleTheme?: () => void;
  onCompose?: () => void;
  onOpenPalette?: () => void;
  listenersLive?: boolean;
  lang?: "zh" | "en";
  className?: string;
}

/**
 * 中栏（冻结）。`items` 是已筛选、已排序的行；`inboxCandidates` 是三胶囊过滤前的
 * 可见收件候选（同一排序），供 OTP 卡取“已加载来信中的最新验证码”。lang 由组件 usePrefs 取。
 */
export interface MessageListProps {
  items: MailListRow[];
  inboxCandidates: MailListRow[];
  folder: MailFolder;
  filter: MailFilterTab;
  density: ListDensity;
  /** 同一轮渲染共用的时钟（毫秒），不为每行建计时器。 */
  now: number;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onAction: OnMailAction;
  onFilter: (tab: MailFilterTab) => void;
  onDensity: (density: ListDensity) => void;
  onStartFlow: () => void;
  onMarkAllRead: () => void;
  onEmptyTrash?: () => void;
  onCompose: () => void;
  onOpenSearch: () => void;
  onRefresh: () => void;
  loading?: boolean;
  error?: string | null;
  hasMore?: boolean;
  onLoadMore?: () => void;
  drafts: DraftSummary[];
  onOpenDraft: (draftId: string) => void;
}

/** 待办面板（冻结）：只操作已有邮件，没有选中就不造 mailKey。 */
export interface MailTodosProps {
  /** 当前范围里带待办的行。 */
  items: MailListRow[];
  getState: (key: string) => State | undefined;
  selected: MailListRow | null;
  onAction: OnMailAction;
  onOpen: (mailKey: string) => void;
  loading?: boolean;
  error?: string | null;
  onRefresh: () => void;
}

/** 命令面板（冻结新增 onNavigate / onStartFlow；旧回调保留）。 */
export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompose: () => void;
  onOpenSettings: (tab?: SettingsModalTab) => void;
  onOpenListeners: () => void;
  onToggleTheme: () => void;
  onRefresh: () => void;
  onSelectSource: (key: string) => void;
  onOpenAi: () => void;
  sources: SourceNavItem[];
  /** 冻结新增：跳转到九条固定入口。 */
  onNavigate: (folder: MailFolder) => void;
  /** 冻结新增：只有本批可进入时才提供。 */
  onStartFlow?: () => void;
}
