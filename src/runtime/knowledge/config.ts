// Knowledge-engine configuration, read from environment variables only (see .env.example).
import path from 'node:path';
import os from 'node:os';
import type { S3Config } from './storage/artifactStore';

export interface KnowledgeConfig {
  dataDir: string;
  artifactStore: 'local' | 's3';
  s3?: S3Config;
  apiHost: string;
  apiPort: number;
  adminToken?: string; // bootstrap token for creating workspaces via the REST API
  rateLimitPerMinute: number;
  maxArtifactBytes: number;
}

export function loadKnowledgeConfig(env: NodeJS.ProcessEnv = process.env, fallbackDataDir?: string): KnowledgeConfig {
  const dataDir = env.SPIDYY_KNOWLEDGE_DIR || path.join(fallbackDataDir || path.join(os.homedir(), '.spidyy'), 'knowledge');
  const store = (env.SPIDYY_ARTIFACT_STORE || 'local') as 'local' | 's3';
  if (store !== 'local' && store !== 's3') throw new Error('SPIDYY_ARTIFACT_STORE must be "local" or "s3"');
  let s3: S3Config | undefined;
  if (store === 's3') {
    const need = ['SPIDYY_S3_ENDPOINT', 'SPIDYY_S3_BUCKET', 'SPIDYY_S3_ACCESS_KEY_ID', 'SPIDYY_S3_SECRET_ACCESS_KEY'];
    const missing = need.filter((k) => !env[k]);
    if (missing.length) throw new Error(`S3 artifact store selected but missing: ${missing.join(', ')}`);
    s3 = {
      endpoint: env.SPIDYY_S3_ENDPOINT!,
      region: env.SPIDYY_S3_REGION || 'auto',
      bucket: env.SPIDYY_S3_BUCKET!,
      accessKeyId: env.SPIDYY_S3_ACCESS_KEY_ID!,
      secretAccessKey: env.SPIDYY_S3_SECRET_ACCESS_KEY!,
      forcePathStyle: env.SPIDYY_S3_FORCE_PATH_STYLE === '1',
    };
  }
  return {
    dataDir,
    artifactStore: store,
    s3,
    apiHost: env.SPIDYY_API_HOST || '127.0.0.1',
    apiPort: Number(env.SPIDYY_API_PORT || 0),
    adminToken: env.SPIDYY_ADMIN_TOKEN || undefined,
    rateLimitPerMinute: Number(env.SPIDYY_API_RATE_LIMIT || 240),
    maxArtifactBytes: Number(env.SPIDYY_MAX_ARTIFACT_MB || 15) * 1024 * 1024,
  };
}
