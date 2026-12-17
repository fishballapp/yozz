import type * as React from 'react';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { DISCARD_WARNING } from './intent';

export const DiscardConfirm = (props: {
  trigger: React.ReactElement;
  title: string;
  onConfirm: () => Promise<void>;
}) => (
  <ConfirmDialog
    {...props}
    description={DISCARD_WARNING}
    confirmLabel="Discard"
    busyLabel="Discarding…"
  />
);
