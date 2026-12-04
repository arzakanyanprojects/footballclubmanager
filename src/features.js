import { CalendarClock } from 'lucide-react';
import { useClub } from './components/ui';

// Settings → Features: parts of the app an admin can switch off for the whole club (electron/service.js
// FEATURES). A feature is on unless the club setting feature_<id> is '0'. While the club settings are still
// loading, features count as off, so a switched-off part never flashes up at start.
export const FEATURES = [{ id: 'schedule', icon: CalendarClock, label: 'nav.schedule', hint: 'features.schedule.hint' }];

export const featureOn = (club, id) => !!club && !club.loading && club[`feature_${id}`] !== '0';

export function useFeatures() {
  const club = useClub();
  return (id) => featureOn(club, id);
}
