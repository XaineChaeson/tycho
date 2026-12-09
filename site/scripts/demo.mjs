// Spawned with disposable data, login and Git directories by build.mjs.
import { buildInteractiveDemo } from '../../scripts/gen-demo-bundle.ts';

await buildInteractiveDemo(process.argv[2], { preview: true });
