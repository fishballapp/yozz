import { useId } from 'react';

const Z = 'M0 0H76V26L36 74H76V100H0V74L40 26H0Z';

export const Wordmark = ({ className }: { className?: string }) => {
  const cut = useId();
  return (
    <svg
      viewBox="0 0 334 100"
      className={className}
      fill="currentColor"
      fillRule="evenodd"
      role="img"
      aria-label="YOZZ"
    >
      <mask id={cut}>
        <rect width="334" height="100" fill="#fff" />
        <rect y="46.5" width="334" height="7" fill="#000" />
      </mask>
      <g mask={`url(#${cut})`} transform="translate(17.63 0) skewX(-10)">
        <path d="M0 0H26L38 30L50 0H76L51 58V100H25V58Z" />
        <path transform="translate(80 0)" d="M0 0H76V100H0ZM26 26H50V74H26Z" />
        <path transform="translate(160 0)" d={Z} />
        <path transform="translate(240 0)" d={Z} />
      </g>
    </svg>
  );
};
