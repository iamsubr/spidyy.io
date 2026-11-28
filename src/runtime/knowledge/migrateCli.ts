// `npm run kb:migrate` — applies pending knowledge/learning migrations and prints schema versions.
import { KnowledgeService } from './service';
import { loadKnowledgeConfig } from './config';

const cfg = loadKnowledgeConfig(process.env, process.env.SPIDYY_DATA_DIR);
const svc = new KnowledgeService(cfg);
console.log(JSON.stringify({ dataDir: cfg.dataDir, ...svc.health() }, null, 2));
svc.close();
