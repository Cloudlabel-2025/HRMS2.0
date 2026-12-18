import './globals.css';
import { Geist } from 'next/font/google';
import { AuthProvider } from '@/lib/auth';
import { SettingsProvider } from '@/lib/settings';
import BootstrapClient from '@/components/BootstrapClient';

const geist = Geist({
  subsets: ['latin'],
  display: 'swap',
});

export const metadata = {
  title: 'HRMS Admin Panel',
  description: 'Enterprise Human Resource Management System',
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: 'any' },
      { url: '/icon.png', type: 'image/png' },
    ],
    apple: [
      { url: '/apple-touch-icon.png' },
    ],
  },
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" className={geist.className}>
      <body suppressHydrationWarning>
        <AuthProvider>
          <SettingsProvider>
            {children}
          </SettingsProvider>
        </AuthProvider>
        <BootstrapClient />
      </body>
    </html>
  );
}
