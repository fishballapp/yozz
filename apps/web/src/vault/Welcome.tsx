import { CheckIcon } from '@phosphor-icons/react';
import { cn } from 'cn';
import { authPrompt, authProseClass } from './AuthColumn';
import { MagicLinkFlow } from './LinkSentActions';
import { SetupSteps } from './SetupSteps';

const CHECK = (
  <CheckIcon size={12} weight="bold" aria-hidden className="shrink-0 self-center text-signal" />
);

export const Welcome = () => (
  <MagicLinkFlow
    kind="login"
    progress={<SetupSteps current={1} />}
    footer={authPrompt('Already have an account?', '/login', 'Log in')}
    before={
      <div className="mb-8">
        <p className={cn('flex items-baseline gap-2.5', authProseClass)}>
          {CHECK}
          Your mail stays wherever it already lives.
        </p>
        <p className="mt-3 text-2xs text-paper-faint">
          YOZZ connects to your existing accounts over IMAP and SMTP.
        </p>
        <p className="mt-2 text-2xs text-paper-faint">
          YOZZ doesn't add end-to-end encryption. Your provider keeps the access it already has.
        </p>
      </div>
    }
    after={
      <p className="mt-4 text-2xs text-paper-faint">
        By creating an account, you agree to the{' '}
        <a href="https://yozz.app/terms" className="text-paper-dim underline">
          Terms
        </a>
        . The{' '}
        <a href="https://yozz.app/privacy" className="text-paper-dim underline">
          Privacy policy
        </a>{' '}
        says how your data is handled.
      </p>
    }
  />
);
