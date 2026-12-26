import React, { type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Element, Root } from "hast";
import { mentionRanges } from "./mentionSyntax";

const elements = [
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "strong", "em", "del", "ol", "ul", "li",
  "blockquote", "pre", "code", "table", "thead", "tbody", "tr", "th", "td", "hr",
  "a", "span", "img", "br",
];

function transformUrl(value: string, attribute: string) {
  if (attribute !== "href" || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  try {
    const url = new URL(value, window.location.href);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    // A malformed destination is displayed as ordinary link text.
  }
  return undefined;
}

function markMentions(source: string) {
  function annotate(parent: Root | Element) {
    type Child = Root["children"][number];
    parent.children = parent.children.flatMap((child): Child[] => {
      if (child.type !== "text") {
        if (child.type === "element" && !["a", "code", "pre"].includes(child.tagName)) annotate(child);
        return [child];
      }
      const parts: Child[] = [];
      let end = 0;
      for (const match of mentionRanges(child.value, source)) {
        const { start } = match;
        if (start > end) parts.push({ type: "text", value: child.value.slice(end, start) });
        parts.push({
          type: "element", tagName: "span", properties: { className: ["mention"], dataMention: match.text.slice(1) },
          children: [{ type: "text", value: match.text }],
        });
        end = match.end;
      }
      if (end === 0) return [child];
      if (end < child.value.length) parts.push({ type: "text", value: child.value.slice(end) });
      return parts;
    }) as typeof parent.children;
  }

  return (tree: Root) => annotate(tree);
}

function SafeLink({ href, children }: { href?: string; children?: ReactNode }) {
  if (!href) return <>{children}</>;
  const external = new URL(href).origin !== window.location.origin;
  return <a href={href} target={external ? "_blank" : undefined}
    rel={external ? "noopener noreferrer" : undefined}>{children}</a>;
}

class MarkdownFallback extends React.Component<{ plain: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <p>{this.props.plain}</p> : this.props.children;
  }
}

export const MessageMarkdown = React.memo(function MessageMarkdown({ content, mentionSource, mentionAction }: {
  content: string; mentionSource?: string;
  mentionAction: (handle: string) => (() => void) | undefined;
}) {
  return <div className="msg-markdown">
    <MarkdownFallback key={content} plain={content}>
      <Markdown allowedElements={elements} remarkPlugins={[[remarkGfm, { singleTilde: false }]]}
        rehypePlugins={mentionSource ? [[markMentions, mentionSource]] : []}
        urlTransform={transformUrl}
        components={{
          a: SafeLink,
          span: ({ children, node }) => {
            const handle = node?.properties.dataMention;
            if (typeof handle !== "string") return <span>{children}</span>;
            const action = mentionAction(handle);
            return action
              ? <button type="button" className="mention" onClick={action}>{children}</button>
              : <span className="mention">{children}</span>;
          },
          img: ({ alt }) => <>{alt}</>,
          pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
          table: ({ children }) => <div className="msg-table" role="region" aria-label="메시지 표" tabIndex={0}>
            <table>{children}</table>
          </div>,
        }}>{content}</Markdown>
    </MarkdownFallback>
  </div>;
});
