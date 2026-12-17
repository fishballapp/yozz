import type { ChangeEvent, ReactNode } from 'react';
import { FieldRow, PasswordInput } from '../ui/Field';
import { MIN_PASSWORD_LENGTH as MIN } from './unlock';

type Props = {
  idPrefix: string;
  label?: string;
  password: string;
  confirmPassword: string;
  onPassword: (value: string) => void;
  onConfirmPassword: (value: string) => void;
  isDisabled: boolean;
  autoFocus?: boolean;
  ground?: 'page' | 'sunken';
  errors?: { readonly password?: ReactNode; readonly confirm?: ReactNode };
};

export const PasswordFields = (p: Props) => {
  const { idPrefix, label = 'Password', password, confirmPassword, errors = {} } = p;
  const len = password.length;
  const isMatch = confirmPassword === password;
  const unit = len === 1 ? 'character' : 'characters';
  const lenStatus = len === 0 ? `${MIN} characters minimum` : `${len} ${unit} · ${MIN} minimum`;
  const matchStatus = isMatch ? 'Matches' : 'Doesn’t match yet';
  const pwId = `${idPrefix}-password`;
  const cfId = `${idPrefix}-confirm`;
  const input = (id: string, value: string, set: (v: string) => void, autoFocus?: boolean) => ({
    id,
    value,
    autoFocus,
    autoComplete: 'new-password' as const,
    ground: p.ground,
    disabled: p.isDisabled,
    'aria-describedby': `${id}-status`,
    onChange: (e: ChangeEvent<HTMLInputElement>) => set(e.target.value),
  });
  return (
    <>
      <FieldRow label={label} htmlFor={pwId} status={lenStatus} isStatusMet={len >= MIN}>
        <PasswordInput {...input(pwId, password, p.onPassword, p.autoFocus)} />
        {errors.password}
      </FieldRow>
      <FieldRow
        label={`Confirm ${label.toLowerCase()}`}
        htmlFor={cfId}
        status={confirmPassword ? matchStatus : null}
        isStatusMet={Boolean(confirmPassword) && isMatch}
      >
        <PasswordInput {...input(cfId, confirmPassword, p.onConfirmPassword)} />
        {errors.confirm}
      </FieldRow>
    </>
  );
};
