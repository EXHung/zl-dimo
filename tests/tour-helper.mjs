import { recordTour } from '../src/dashboard.mjs';
import { tours } from '../frontend/tours.mjs';

// Browser tests that are not about onboarding start with every automatic tour already seen,
// so the first-run overlay does not sit over the screen under test.
export function skipAutoTours(db) {
  for (const tour of Object.values(tours)) {
    if (tour.auto) recordTour(db, { tour: tour.id, version: tour.version, status: 'completed' });
  }
}
