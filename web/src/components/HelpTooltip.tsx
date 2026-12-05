import React, { useEffect, useRef, useState } from 'react';
import { HelpCircle, X } from 'lucide-react';

interface HelpTooltipProps {
  title: string;
  description: string;
  recommended?: string;
  impact?: string;
  align?: 'left' | 'right';
}

export const HelpTooltip: React.FC<HelpTooltipProps> = ({
  title,
  description,
  recommended,
  impact,
  align = 'left',
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative inline-flex items-center align-middle">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-label={`查看「${title}」说明`}
        title={`点击查看「${title}」说明`}
        className={`inline-flex items-center justify-center w-5 h-5 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1E4D3B] ${
          open
            ? 'text-[#1E4D3B] bg-[#1E4D3B]/10'
            : 'text-[#5A6760] hover:text-[#1E4D3B] hover:bg-[#EFECE5]'
        }`}
      >
        <HelpCircle className="w-3.5 h-3.5" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={`${title} 配置说明`}
          className={`absolute z-50 top-full mt-2 w-72 sm:w-80 bg-white border border-[#D8D1C4] rounded-lg shadow-lg p-3.5 text-left ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          <div className="flex items-start justify-between gap-2 pb-2 mb-2 border-b border-[#EFECE5]">
            <span className="text-xs font-semibold text-[#1B2420] leading-snug">{title}</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="关闭说明"
              className="text-[#5A6760] hover:text-[#1B2420] p-0.5 rounded transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <p className="text-xs text-[#3C4842] leading-relaxed">{description}</p>
          {recommended && (
            <div className="mt-2.5 pt-2 border-t border-[#F3F0E8] text-xs text-[#5A6760]">
              <span className="font-medium text-[#1E4D3B]">推荐设置：</span>
              <span className="font-mono tabular-nums text-[#1B2420]">{recommended}</span>
            </div>
          )}
          {impact && (
            <div className="mt-1.5 text-xs text-[#5A6760] leading-relaxed">
              <span className="font-medium text-[#0F6B73]">调节影响：</span>
              <span>{impact}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
