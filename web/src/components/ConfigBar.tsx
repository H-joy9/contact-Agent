import { CaretDown, SlidersHorizontal } from "@phosphor-icons/react";
import { useMemo } from "react";
import type { SessionConfigOption } from "../types";

function displayNameOf(option: SessionConfigOption): string {
  const current = option.options?.find((o) => o.value === option.currentValue);
  return current?.name ?? String(option.currentValue);
}

export function ConfigBar({
  options,
  onSet,
}: {
  options: SessionConfigOption[];
  onSet: (configId: string, value: string) => void;
}) {
  const selects = useMemo(
    () => options.filter((o) => o.type === "select" && Array.isArray(o.options) && o.options.length > 1),
    [options],
  );

  if (selects.length === 0) return null;

  return (
    <div className="config-bar" aria-label="会话配置">
      <span className="config-bar-label">
        <SlidersHorizontal size={14} aria-hidden="true" />
        配置
      </span>
      {selects.map((option) => (
        <label className="config-item" key={option.id}>
          <span className="config-item-name">{option.name}</span>
          <span className="control control-sm">
            <select
              value={String(option.currentValue)}
              onChange={(event) => onSet(option.id, event.target.value)}
              aria-label={option.name}
            >
              {option.options!.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.name}
                </option>
              ))}
            </select>
            <CaretDown size={12} aria-hidden="true" className="control-caret" />
          </span>
        </label>
      ))}
      <span className="config-hint muted small">切换对下一次对话生效</span>
    </div>
  );
}

export function currentModelName(options: SessionConfigOption[]): string | null {
  const model = options.find((o) => o.category === "model");
  return model ? displayNameOf(model) : null;
}
