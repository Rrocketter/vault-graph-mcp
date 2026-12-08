// Runs before `npm publish`: the tests, without the timing tests. They depend on the machine,
// and the test workflow runs them on their own.
import { spawnSync } from 'node:child_process';

const result = spawnSync(process.execPath, ['--test'], { stdio: 'inherit', env: { ...process.env, VGM_SKIP_PERF: '1' } });
process.exit(result.status ?? 1);
