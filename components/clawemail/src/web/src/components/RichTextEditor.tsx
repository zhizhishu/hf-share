// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the extension set now matches the reference compose window
//     (reference/clawemail/WaftMail/src/components/ComposeWindow.tsx:164-172, imports at :9-14):
//     StarterKit with link/underline wired separately, Underline, Link(openOnClick:false),
//     TextStyle, Color, TextAlign(heading+paragraph) and Placeholder. Heading levels stay 2/3 —
//     a mail body never needs an H1 — and the reference's "no code block / no horizontal rule"
//     choice is kept.
//   - the execCommand-style vocabulary ComposeCard already calls (bold, insertUnorderedList,
//     formatBlock, createLink, insertHTML…) is unchanged; text-align, text colour and
//     clear-formatting commands were added so ComposeModal can drive one toolbar off this editor.
//   - state()/onState additionally report align/color/href so a toolbar can light those up. The
//     legacy fields keep their exact names and types and the new ones are optional, so the
//     existing consumer's `RichFmt` literals still type-check.
//   - onCreate now reports the initial document through onChange as well: a compose surface that
//     seeds a quoted reply needs the canonical HTML/plain text of the opened body, not just the
//     string it passed in (ClawEmail's ComposeModal footer/count and draft fingerprint read it).
//   - removeFormat also unsets text alignment explicitly: clearNodes normalises blocks to
//     paragraphs, but relying on the attribute default to wipe `textAlign` is not a guarantee.
//   - the TipTap instance is created once (deps []) and every callback travels through a ref, so a
//     parent setState can never feed a stale closure back into ProseMirror.
import { forwardRef, useImperativeHandle, useRef } from "react";
import { useEditor, EditorContent, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Underline } from "@tiptap/extension-underline";
import { Link } from "@tiptap/extension-link";
import { Placeholder } from "@tiptap/extension-placeholder";
import { TextAlign } from "@tiptap/extension-text-align";
import { TextStyle } from "@tiptap/extension-text-style";
import { Color } from "@tiptap/extension-color";

/**
 * 富文本编辑器（TipTap 3.35.1 / ProseMirror）。
 *
 * 为什么用它：ProseMirror 的 schema 是白名单模型 —— 不在 schema 里的节点物理上进不来，
 * div soup 与杂散内联 style 从根上不会出现；粘贴 Word/Outlook 富文本也会被自动过滤，
 * 这正是邮件正文最容易翻车的地方。
 *
 * 体积代价：@tiptap/* 约 100KB gzip，所以本组件只应动态 import（见 ComposeCard / ComposeModal），
 * 不要进首屏主包。
 *
 * 两个消费方：
 *   · ComposeCard —— 用 innerHTML / setHTML / run() / state() 的旧 execCommand 词表；
 *   · ComposeModal —— 自己画工具栏，靠 run() 发命令、靠 onState() 点灯。
 * 所以这里的命令词表是两边共同的下限：加命令只加别名，绝不改旧名字。
 */

export type RichAlign = "left" | "center" | "right" | "justify";

export type RichFmt = {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  ul: boolean;
  ol: boolean;
  block: "" | "p" | "h2" | "h3" | "blockquote";
  link: boolean;
  /** 以下三项是本次升级新增（可选）：旧消费方的字面量对象仍可赋值。 */
  align?: RichAlign;
  /** 当前 textStyle 的颜色（#rrggbb 或 rgb()…）；未染色为 null。 */
  color?: string | null;
  /** 当前链接的 href（光标在链接里时），否则 null。 */
  href?: string | null;
};

export type RichEditorHandle = {
  /** 兼容旧用法：读当前 HTML */
  readonly innerHTML: string;
  /** 兼容旧用法：整体替换内容 */
  innerHTML2?: never;
  setHTML(html: string): void;
  focus(): void;
  /** 工具栏命令（沿用旧的 execCommand 名字，内部映射到 TipTap 命令） */
  run(cmd: string, val?: string): void;
  state(): RichFmt;
  /** 纯文本（块之间用 \n 分隔）：统计字数、发送前检查都读它，避免再写一遍去标签正则。 */
  getText(): string;
};

type Props = {
  initialHTML?: string;
  onChange?: (html: string) => void;
  /** 光标移动/命令执行后回报当前格式，供工具栏高亮（真实状态，不猜测）。 */
  onState?: (fmt: RichFmt) => void;
  placeholder?: string;
};

const EMPTY_FMT: RichFmt = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  ul: false,
  ol: false,
  block: "",
  link: false,
  align: "left",
  color: null,
  href: null
};

const ALIGNMENTS: ReadonlySet<string> = new Set(["left", "center", "right", "justify"]);

export function mapFmt(editor: Editor | null): RichFmt {
  if (!editor) return EMPTY_FMT;
  // TextAlign 把 textAlign 挂在 heading/paragraph 的 attrs 上，不是 mark。
  const alignAttr =
    editor.getAttributes("heading").textAlign ?? editor.getAttributes("paragraph").textAlign ?? "left";
  const colorAttr = editor.getAttributes("textStyle").color;
  const hrefAttr = editor.getAttributes("link").href;
  return {
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    underline: editor.isActive("underline"),
    strike: editor.isActive("strike"),
    ul: editor.isActive("bulletList"),
    ol: editor.isActive("orderedList"),
    block: editor.isActive("heading", { level: 2 })
      ? "h2"
      : editor.isActive("heading", { level: 3 })
        ? "h3"
        : editor.isActive("blockquote")
          ? "blockquote"
          : editor.isActive("paragraph")
            ? "p"
            : "p",
    link: editor.isActive("link"),
    align: ALIGNMENTS.has(String(alignAttr)) ? (String(alignAttr) as RichAlign) : "left",
    color: typeof colorAttr === "string" && colorAttr ? colorAttr : null,
    href: typeof hrefAttr === "string" && hrefAttr ? hrefAttr : null
  };
}

function applyCommand(editor: Editor | null, cmd: string, val?: string): void {
  if (!editor) return;
  const c = editor.chain().focus();
  switch (cmd) {
    case "bold": c.toggleBold().run(); break;
    case "italic": c.toggleItalic().run(); break;
    case "underline": c.toggleUnderline().run(); break;
    case "strikeThrough": c.toggleStrike().run(); break;
    case "insertUnorderedList": c.toggleBulletList().run(); break;
    case "insertOrderedList": c.toggleOrderedList().run(); break;
    case "formatBlock": {
      const tag = (val || "p").toLowerCase();
      if (tag === "blockquote") {
        c.toggleBlockquote().run();
      } else if (tag === "h2" || tag === "h3") {
        const level = Number(tag.slice(1)) as 2 | 3;
        // 同级别再点一次 → 退回普通段落（真实的开关语义，而不是永远 setParagraph）
        if (editor.isActive("heading", { level })) c.setParagraph().run();
        else c.setHeading({ level }).run();
      } else {
        c.setParagraph().run();
      }
      break;
    }
    // 对齐：再点同一个对齐方式不会取消（邮件客户端都用 left 兜底），只有逗号外的值被忽略。
    case "justifyLeft": c.setTextAlign("left").run(); break;
    case "justifyCenter": c.setTextAlign("center").run(); break;
    case "justifyRight": c.setTextAlign("right").run(); break;
    case "justifyFull": c.setTextAlign("justify").run(); break;
    // 颜色：Color 扩展写进 textStyle mark；空值等于回退默认墨色。
    case "color":
      if (val) c.setColor(val).run();
      else c.unsetColor().run();
      break;
    case "unsetColor": c.unsetColor().run(); break;
    // 清除格式：既有 mark（粗/斜/色/链接…）也有块级标题/引用/对齐。
    // clearNodes 只把块规范成段落（理应回到 attrs 默认），textAlign 再显式 unset 一次，
    // 不把「属性默认值会替我清掉」当成保证。
    case "removeFormat": c.unsetAllMarks().unsetTextAlign().clearNodes().run(); break;
    case "createLink": c.extendMarkRange("link").setLink({ href: val || "" }).run(); break;
    case "unlink": c.unsetLink().run(); break;
    case "insertHTML": c.insertContent(val || "").run(); break;
    case "undo": c.undo().run(); break;
    case "redo": c.redo().run(); break;
    default: break;
  }
}

export const RichTextEditor = forwardRef<RichEditorHandle, Props>(function RichTextEditor(
  { initialHTML = "", onChange, onState, placeholder },
  ref
) {
  // 回调走 ref，避免 useEditor 闭包捕获首帧 props（否则父组件 setState 会因旧闭包失效）。
  const onChangeRef = useRef(onChange);
  const onStateRef = useRef(onState);
  onChangeRef.current = onChange;
  onStateRef.current = onState;
  // Placeholder 是扩展级配置，编辑器只创建一次；占位文案取挂载时的值（与参考窗口一致）。
  const placeholderRef = useRef(placeholder ?? "");

  const editor = useEditor({
    extensions: [
      // 邮件正文需要的最小集合：粗/斜/下划线/删除线/标题/列表/引用/链接/换行/撤销。
      // link 与 underline 在 StarterKit 里关掉、单独引入（参考 ComposeWindow.tsx:165-166）。
      StarterKit.configure({
        heading: { levels: [2, 3] },
        blockquote: {},
        codeBlock: false,
        horizontalRule: false,
        link: false,
        underline: false
      }),
      Underline,
      // 邮件里的链接不在编辑器内跳转（点一下会丢掉光标位置），粘贴的纯 URL 仍然自动成链。
      Link.configure({ openOnClick: false, autolink: true }),
      TextStyle,
      Color,
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      Placeholder.configure({
        placeholder: placeholderRef.current,
        emptyEditorClass: "is-editor-empty",
        emptyNodeClass: "is-empty"
      })
    ],
    content: initialHTML || "",
    editorProps: {
      attributes: {
        class: "rt-content",
        // 旧样式表里的 .rt-content[data-placeholder]:empty::before 仍在用这个属性；
        // Placeholder 扩展给空段落加的 data-placeholder 才是真正生效的那一份。
        "data-placeholder": placeholderRef.current
      }
    },
    onUpdate: ({ editor: e }) => {
      onChangeRef.current?.(e.getHTML());
      onStateRef.current?.(mapFmt(e));
    },
    onSelectionUpdate: ({ editor: e }) => onStateRef.current?.(mapFmt(e)),
    onCreate: ({ editor: e }) => {
      // 初始文档也要报一次：调用方需要「打开这一刻」的真实 HTML/纯文本（引用正文的计数、草稿指纹）。
      onChangeRef.current?.(e.getHTML());
      onStateRef.current?.(mapFmt(e));
    }
  });

  useImperativeHandle(
    ref,
    () => ({
      get innerHTML() {
        return editor?.getHTML() ?? "";
      },
      setHTML(html: string) {
        editor?.commands.setContent(html || "");
      },
      focus() {
        editor?.commands.focus();
      },
      run(cmd: string, val?: string) {
        applyCommand(editor, cmd, val);
        onStateRef.current?.(mapFmt(editor));
      },
      state() {
        return mapFmt(editor);
      },
      getText() {
        return editor?.getText({ blockSeparator: "\n" }) ?? "";
      }
    }),
    [editor]
  );

  return <EditorContent editor={editor} className="rt-wrap" />;
});
