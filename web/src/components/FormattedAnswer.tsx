import React from 'react';
import { ExternalLink } from 'lucide-react';
import { isSafeHttpUrl } from '../services/caremateApi';

interface FormattedAnswerProps {
  text: string;
}

function renderInline(line: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Split by **bold**, `code`, and raw https:// URLs
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|https?:\/\/[^\s)）\]】]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`b_${keyIdx++}`} className="font-semibold text-[#1B2420]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`c_${keyIdx++}`}
          className="font-mono tabular-nums text-[12.5px] px-1.5 py-0.5 rounded bg-[#EFECE5] text-[#1E4D3B]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (isSafeHttpUrl(token)) {
      nodes.push(
        <a
          key={`u_${keyIdx++}`}
          href={token}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[#0F6B73] underline underline-offset-2 hover:text-[#1E4D3B] break-all"
        >
          <span>{token}</span>
          <ExternalLink className="w-3 h-3 shrink-0 inline" />
        </a>,
      );
    } else {
      nodes.push(token);
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

export const FormattedAnswer: React.FC<FormattedAnswerProps> = ({ text }) => {
  const lines = text.split('\n');

  return (
    <div className="space-y-2 text-[14.5px] leading-relaxed text-[#25302B]">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return <div key={idx} className="h-1" />;

        if (line === '---') {
          return <hr key={idx} className="border-[#E2DDD3] my-3" />;
        }
        if (line.startsWith('### ')) {
          return (
            <h4 key={idx} className="text-[15px] font-semibold text-[#1B2420] pt-2">
              {renderInline(line.slice(4))}
            </h4>
          );
        }
        if (line.startsWith('## ')) {
          return (
            <h3 key={idx} className="text-base font-semibold text-[#1B2420] pt-2">
              {renderInline(line.slice(3))}
            </h3>
          );
        }
        if (line.startsWith('> ')) {
          return (
            <div
              key={idx}
              className="px-3.5 py-2.5 rounded-md bg-[#F3F0E8] border border-[#E2DDD3] text-xs text-[#435049] leading-relaxed"
            >
              {renderInline(line.slice(2))}
            </div>
          );
        }
        if (line.startsWith('- ') || line.startsWith('* ')) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="text-[#1E4D3B] mt-0.5 select-none">•</span>
              <div className="flex-1">{renderInline(line.slice(2))}</div>
            </div>
          );
        }
        const orderedMatch = line.match(/^(\d+)\.\s+(.*)$/);
        if (orderedMatch) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="font-mono tabular-nums text-xs font-semibold text-[#1E4D3B] mt-1 shrink-0">
                {orderedMatch[1]}.
              </span>
              <div className="flex-1">{renderInline(orderedMatch[2])}</div>
            </div>
          );
        }
        if (line.startsWith('*') && line.endsWith('*') && line.length > 2) {
          return (
            <p key={idx} className="text-xs text-[#5A6760] leading-relaxed">
              {line.slice(1, -1)}
            </p>
          );
        }

        return <p key={idx}>{renderInline(line)}</p>;
      })}
    </div>
  );
};
