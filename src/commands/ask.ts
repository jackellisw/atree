import type { Command } from "commander";
import { answer, ask, findAsker } from "../ask.js";
import { AskId, GraphError, Recipient, parseNodeId } from "../schema.js";
import * as store from "../store.js";
import { command, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("ask")
    .argument("<to>", "a piece, lead or user")
    .argument("<question>")
    .option("--about <piece>", "when the lead asks the user: the piece the question is about, which then needs the user")
    .option("--from <who>", "who asks, a piece or lead; by default the session or worktree this runs in")
    .description("ask a piece, the lead session or the user a question; the answer comes back to this session as a message")
    .action(
      command(async (to: string, question: string, opts: { about?: string; from?: string }) => {
        const root = repo();
        const target = Recipient.safeParse(to);
        if (!target.success) throw new GraphError(`ask a piece, lead or user, not "${to}"`);
        const from = findAsker(store.load(root), root, process.cwd(), process.env.OPENCODE_SESSION_ID, opts.from);
        const about = opts.about === undefined ? undefined : parseNodeId(opts.about);
        const { lines } = await ask(root, { from, to: target.data, question, about }, process.env);
        for (const line of lines) console.log(line);
      }),
    );

  program
    .command("answer")
    .argument("<ask-id>", "the id atree ask gave the question")
    .argument("<text>")
    .description("answer a question; the answer reaches the session that asked as a message")
    .action(
      command(async (id: string, text: string) => {
        const askId = AskId.safeParse(id);
        if (!askId.success) throw new GraphError(`no question "${id}"`);
        console.log(await answer(repo(), askId.data, text, process.env));
      }),
    );
}
