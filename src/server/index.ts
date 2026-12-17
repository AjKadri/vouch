import { app } from './app.js';
import { config } from './config.js';
import * as jobs from './jobs.js';

jobs.recoverOnStart();
jobs.startLoops();
app.listen(config.port, config.host, () => console.log(`vouch listening on ${config.host}:${config.port}`));
