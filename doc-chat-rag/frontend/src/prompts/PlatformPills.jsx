import React from 'react';
import { PLATFORMS } from './promptEngine.js';

/**
 * Shared row of 6 platform selector pills matching both reference screenshots:
 * HAL GPT | ChatGPT | Gemini | Google AI Studio | Claude | Microsoft Copilot
 */
export default function PlatformPills({ selectedId, onSelect }) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Target AI platform">
      {PLATFORMS.map((platform) => {
        const selected = platform.id === selectedId;
        return (
          <button
            key={platform.id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onSelect(platform.id)}
            className={`inline-flex h-8 items-center gap-2 rounded-full px-3.5 text-[12.5px] cursor-pointer ${
              selected ? 'pg-pill-selected' : 'pg-pill font-medium'
            }`}
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: platform.dotColor }}
              aria-hidden="true"
            />
            <span className="whitespace-nowrap">{platform.name}</span>
          </button>
        );
      })}
    </div>
  );
}
