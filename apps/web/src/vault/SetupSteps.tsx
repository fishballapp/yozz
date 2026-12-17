import { CheckIcon } from '@phosphor-icons/react';
import { cn } from 'cn';
import { Fragment } from 'react';

const STEPS = ['Email', 'Login', 'Address'] as const;
const STATES = ['done', 'current', 'pending'] as const;
const STATE_CLS = { done: 'text-paper-dim', current: 'font-medium text-paper', pending: '' };
const SEP = (
  <li aria-hidden className="text-paper-faint">
    ·
  </li>
);
const CHECK = (
  <CheckIcon size={10} weight="bold" className="text-signal" aria-label="Done:" role="img" />
);
export type SetupStep = 1 | 2 | 3;

export const SetupSteps = ({ current }: { current: SetupStep }) => (
  <ol
    aria-label="Setting up YOZZ"
    className="flex items-center gap-x-2 font-mono text-2xs whitespace-nowrap text-paper-faint"
  >
    {STEPS.map((label, i) => {
      const state = STATES[Math.sign(i + 1 - current) + 1] ?? 'pending';
      const icon = state === 'done' ? CHECK : <span>{i + 1}</span>;
      return (
        <Fragment key={label}>
          {i > 0 && SEP}
          <li
            aria-current={state === 'current' ? 'step' : undefined}
            data-state={state}
            className={cn('flex items-center gap-1.5', STATE_CLS[state])}
          >
            {icon}
            {label}
          </li>
        </Fragment>
      );
    })}
  </ol>
);
