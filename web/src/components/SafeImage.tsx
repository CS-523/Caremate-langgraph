import React, { useState } from 'react';
import { Fish, Leaf } from 'lucide-react';

interface SafeImageProps {
  src?: string;
  alt: string;
  domain?: 'fish' | 'flower';
  className?: string;
}

export const SafeImage: React.FC<SafeImageProps> = ({
  src,
  alt,
  domain = 'fish',
  className = 'w-full h-full object-cover',
}) => {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div
        className={`flex flex-col items-center justify-center gap-2 p-4 text-center ${
          domain === 'flower'
            ? 'bg-gradient-to-br from-[#EDF3EE] to-[#E2ECE4] text-[#1E4D3B]'
            : 'bg-gradient-to-br from-[#EAF2F3] to-[#DCE9EC] text-[#0F6B73]'
        } ${className}`}
      >
        {domain === 'flower' ? (
          <Leaf className="w-7 h-7 opacity-65" />
        ) : (
          <Fish className="w-7 h-7 opacity-65" />
        )}
        <span className="text-xs font-medium line-clamp-2 max-w-[180px] opacity-80">{alt}</span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={className}
    />
  );
};
