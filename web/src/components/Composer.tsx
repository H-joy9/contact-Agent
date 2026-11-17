import { PaperPlaneRight, Stop } from "@phosphor-icons/react";
import { KeyboardEvent } from "react";

export function Composer({
  value,
  onChange,
  onSend,
  busy,
  onInterrupt,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  busy: boolean;
  onInterrupt: () => void;
}) {
  const handleKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!busy) onSend();
    }
  };

  return (
    <div className={`composer ${busy ? "busy" : ""}`}>
      <textarea
        value={value}
        placeholder="描述你要完成的任务…"
        aria-label="消息输入"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKey}
        rows={3}
      />
      <div className="composer-bar">
        <div className="composer-hint">
          <kbd>Enter</kbd> 发送
          <span className="sep">·</span>
          <kbd>Shift</kbd> + <kbd>Enter</kbd> 换行
        </div>
        {busy ? (
          <button className="btn danger" onClick={onInterrupt}>
            <Stop size={16} weight="fill" aria-hidden="true" />
            中断
          </button>
        ) : (
          <button className="btn primary" onClick={onSend} disabled={!value.trim()}>
            <PaperPlaneRight size={16} weight="fill" aria-hidden="true" />
            发送
          </button>
        )}
      </div>
    </div>
  );
}
