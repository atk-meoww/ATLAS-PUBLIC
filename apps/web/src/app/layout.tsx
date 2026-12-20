import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'ATLAS — AI Developer Workspace',
  description:
    'Grounded GitHub code intelligence, bug diagnosis, and explicit human-approved developer workflows',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
