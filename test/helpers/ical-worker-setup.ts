import { inject } from 'vitest';
import { configureIcalWorker } from '../../src/icloud/ical-runner.js';

// The worker build from ical-worker-bundle.ts, see there.
configureIcalWorker({ entry: new URL(inject('icalWorkerEntry')) });
