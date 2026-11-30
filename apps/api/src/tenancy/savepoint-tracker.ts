import type {
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';

const STATEMENT =
  /^\s*(SAVEPOINT|RELEASE(?:\s+SAVEPOINT)?|ROLLBACK\s+TO(?:\s+SAVEPOINT)?)\s+("?)([A-Za-z_][A-Za-z0-9_$]*)\2\s*;?\s*$/i;

/**
 * Follows the savepoints a handler opens on the request transaction of a @CommitPoint route
 * (T-0265, security review r15 L1), so `TenantTx.commit` can refuse while one is open: COMMIT
 * would end it silently and a later RELEASE or ROLLBACK TO would fail. Savepoints in this code
 * base are raw statements (`sql\`SAVEPOINT x\``), which reach Kysely as a RawNode. PostgreSQL's
 * rules: SAVEPOINT pushes a name; RELEASE x pops x and every later one; ROLLBACK TO x pops the
 * later ones and keeps x. A statement that fails leaves the transaction aborted, which the
 * commit point refuses on its own.
 */
export class SavepointTracker implements KyselyPlugin {
  readonly #open: string[] = [];

  get open(): readonly string[] {
    return this.#open;
  }

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const node = args.node as RootOperationNode & { sqlFragments?: readonly string[] };
    if (node.kind === 'RawNode' && node.sqlFragments?.length === 1) {
      this.#see(node.sqlFragments[0] ?? '');
    }
    return args.node;
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result;
  }

  #see(text: string): void {
    const m = STATEMENT.exec(text);
    if (!m) return;
    const verb = (m[1] ?? '').toUpperCase();
    const name = (m[2] === '"' ? m[3] : m[3]?.toLowerCase()) ?? '';
    if (verb === 'SAVEPOINT') {
      this.#open.push(name);
      return;
    }
    const at = this.#open.lastIndexOf(name);
    if (at < 0) return; // PostgreSQL refuses it: the transaction is aborted then
    this.#open.length = verb.startsWith('RELEASE') ? at : at + 1;
  }
}
