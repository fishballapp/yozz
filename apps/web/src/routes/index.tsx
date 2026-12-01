import { createFileRoute, redirect } from '@tanstack/react-router';

// The app's `/` is the inbox; the landing page lives on its own origin, yozz.app.
export const Route = createFileRoute('/')({
  beforeLoad: () => {
    throw redirect({ to: '/m/$view', params: { view: 'unified' } });
  },
});
