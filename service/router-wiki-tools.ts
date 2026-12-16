// Router-only catalog paging shares the Wiki tool and its normal policy checks.
import { WIKI_TOOL_NAMES, type WikiTokenGrant, type WikiToolName } from '../shared/wiki.ts';
import { callLibrary, createLibrary, type Caller } from './library.ts';
import { catalogPage } from './catalog-delivery.ts';
import { routerKnowledgeMaterial } from './router-material.ts';
import type { Ctx, Ledger } from './ledger.ts';
import type { RouterTool, Scope } from './tools.ts';
import { InputError } from './errors.ts';
import { described, object } from './tool-schema.ts';

export function routerWikiTools(ledger: Ledger, catalogTriggerMaxChars?: () => number) {
  // The four Wiki tools, spoken through the one implementation the Worker's MCP also uses
  // (service/library.ts, docs/design/knowledge-and-skills.md §4). The Router and a project's Lead
  // hold both grants. A round that must not write — a review — is given `read` alone where the
  // round is known, at the token the Worker's MCP speaks with (service/http.ts). The project
  // comes from the round itself, never from an argument, so no argument can widen the scope.
  const wikiTools = createLibrary(ledger);
  const wikiToolByName = new Map(wikiTools.map((tool) => [tool.name, tool]));
  const ROUTER_WIKI_GRANTS: readonly WikiTokenGrant[] = ['read', 'write'];
  const wikiCaller = (ctx: Ctx, here: Scope): Caller => ({
    ctx, projectId: here.projectId, source: 'router', proposedBy: 'router',
    // An external inbound turn reads only inside this project's own directories; every other turn
    // reads the mounted vault on demand when it names a page or a directory itself.
    readScope: here.origin === 'external' ? 'project' : 'vault',
  });
  const wikiRow = (name: WikiToolName): RouterTool => {
    const tool = wikiToolByName.get(name);
    if (tool === undefined) throw new Error(`Wiki 工具 ${name} 没有实现：service/library.ts`);
    return {
      name,
      description: tool.description,
      inputSchema: name !== 'list_wiki' ? tool.inputSchema : object({ ...tool.inputSchema.properties,
        catalog_version: described('按版本读负责人 Wiki 与技能目录，current 从当前版本开始'),
        offset: { type: 'integer', description: '同版续读填 next_offset' } }),
      async run(args, ctx, here) {
        if (name === 'list_wiki' && args.catalog_version !== undefined) {
          if (args.path_prefix !== undefined || args.vault_id !== undefined) throw new InputError('版本目录不能同时指定知识库或路径');
          const lead = here.leadId ? ledger.findLead(here.leadId) : undefined;
          if (here.leadId && lead?.project_id !== here.projectId) throw new InputError('分管范围已变');
          const knowledge = routerKnowledgeMaterial(ledger, here.projectId, {
            pathPrefixes: lead?.wiki_prefixes ?? [], catalogTriggerMaxChars: catalogTriggerMaxChars?.(),
          });
          return JSON.stringify(catalogPage(knowledge.catalog, args.catalog_version, args.offset));
        }
        const answer = await callLibrary(wikiTools, name, args, wikiCaller(ctx, here), ROUTER_WIKI_GRANTS);
        const text = answer.content.map((block) => block.text).join('\n');
        // A refusal is the service's own answer, said as one rather than as a result.
        if (answer.isError) throw new InputError(text);
        return text;
      },
    };
  };

  return WIKI_TOOL_NAMES.map(wikiRow);
}
