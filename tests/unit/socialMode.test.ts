import { describe, expect, it } from 'vitest';
import { looksLikeSocialTask, SOCIAL_MEDIA_DIRECTIVE } from '../../src/runtime/intelligence/prompts/socialMedia';
import { executorPrompt, plannerPrompt } from '../../src/runtime/intelligence/prompts/system';
import type { Task } from '../../src/shared/types';

const task = (mode?: 'general' | 'social'): Task => ({
  id: 't', prompt: 'x', status: 'created', createdAt: 0, updatedAt: 0,
  scope: { readDirs: [], writeDirs: [], allowedDomains: [], allowDesktop: false, mode, limits: { maxDepth: 2, maxResources: 10, maxMinutes: 5 } as Task['scope']['limits'] },
  plan: null, provider: null, model: null, summary: null, reportPath: null, error: null, usage: { inputTokens: 0, outputTokens: 0 },
});

describe('social media mode', () => {
  it('auto-detects social media objectives', () => {
    expect(looksLikeSocialTask('Write SEO titles for my YouTube video')).toBe(true);
    expect(looksLikeSocialTask('Plan a LinkedIn carousel and an X thread')).toBe(true);
    expect(looksLikeSocialTask('Compare AI video generation platforms pricing')).toBe(false);
    expect(looksLikeSocialTask('Organise my project files')).toBe(false);
  });
  it('adds the directive only in social mode, after the core safety rules', () => {
    const general = executorPrompt(task('general'), ['finish']);
    const social = executorPrompt(task('social'), ['finish']);
    expect(general).not.toContain('SOCIAL MEDIA INTELLIGENCE');
    expect(social).toContain(SOCIAL_MEDIA_DIRECTIVE);
    expect(social.indexOf('Safety rules')).toBeLessThan(social.indexOf('SOCIAL MEDIA INTELLIGENCE'));
    expect(plannerPrompt(task('social'))).toContain('SOCIAL MEDIA mode');
    expect(plannerPrompt()).not.toContain('SOCIAL MEDIA mode');
  });
});
