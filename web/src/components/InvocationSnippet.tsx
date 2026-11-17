import { Check, Copy } from "@phosphor-icons/react";
import { useState } from "react";

export function InvocationSnippet({ snippets }: { snippets: Record<string, string> }) {
  const keys = Object.keys(snippets);
  const [tab, setTab] = useState(keys[0] ?? "");
  const [copied, setCopied] = useState(false);

  if (keys.length === 0) return null;
  const text = snippets[tab] ?? "";

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard may be unavailable */
    }
  };

  return (
    <div className="snippet">
      <div className="snippet-tabs" role="tablist" aria-label="调用示例语言">
        {keys.map((key) => (
          <button
            key={key}
            role="tab"
            aria-selected={key === tab}
            className={`tab ${key === tab ? "active" : ""}`}
            onClick={() => setTab(key)}
          >
            {key}
          </button>
        ))}
        <button className="tab copy" onClick={copy}>
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre>{text}</pre>
    </div>
  );
}
