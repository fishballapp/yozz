import { cn } from 'cn';

export const FileFacts = ({
  tag,
  name,
  size,
  nameClass = 'max-w-56',
}: {
  tag: string;
  name: string;
  size: string;
  nameClass?: string;
}) => (
  <>
    <span className="shrink-0 text-paper-faint">{tag}</span>
    <span dir="auto" className={cn(nameClass, 'truncate text-paper')}>
      {name}
    </span>
    <span className="shrink-0 text-paper-faint">{size}</span>
  </>
);
