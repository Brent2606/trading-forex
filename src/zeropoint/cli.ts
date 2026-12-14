import { FIXED } from './config';
import { runZeroPoint } from './run';

process.stdout.write(JSON.stringify(runZeroPoint(FIXED)));
