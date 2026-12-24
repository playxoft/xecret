import type { Metadata } from 'next';

import { NotificationSettings } from '../../../_components/account-screen';

export const metadata: Metadata = { title: 'Notifications' };

export default function NotificationSettingsPage() {
  return <NotificationSettings />;
}
