import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type {
  CreateDraftResult,
  DeleteResult,
  ListFoldersResult,
  MarkFlagsResult,
  MessageMeta,
  MoveResult,
  ReadMessageResult,
  ReplyDraftInput,
  ReplyDraftResult,
  SearchOptions,
  SendResult,
} from './mail.js';
import type { MessageInput } from './security.js';

/**
 * Structural surface registerTools actually uses. MailService satisfies it
 * (checked at the production call site in index.ts/createServer); tests may
 * supply a fake implementing only the subset they exercise, cast via unknown.
 */
export interface ToolMailService {
  accounts(): string[];
  sanitize(error: unknown): string;
  listFolders(account: string): Promise<ListFoldersResult>;
  searchMessages(account: string, options?: SearchOptions): Promise<MessageMeta[]>;
  readMessage(account: string, mailbox: string, uid: number): Promise<ReadMessageResult>;
  createDraft(account: string, message: MessageInput): Promise<CreateDraftResult>;
  createReplyDraft(account: string, mailbox: string, uid: number, input: ReplyDraftInput): Promise<ReplyDraftResult>;
  sendMessage(account: string, message: MessageInput, dryRun?: boolean): Promise<SendResult>;
  setFlags(
    account: string,
    mailbox: string,
    uid: number,
    flags: { add?: string[]; remove?: string[] },
  ): Promise<MarkFlagsResult>;
  moveMessage(account: string, mailbox: string, uid: number, destination: string): Promise<MoveResult>;
  deleteMessage(account: string, mailbox: string, uid: number): Promise<DeleteResult>;
}

const account = z.string().min(1).describe('Name of the configured mail account');
const mailbox = z.string().min(1).max(255).default('INBOX').describe('IMAP mailbox path');
const uid = z.number().int().positive().describe('IMAP UID of the message');
const recipients = z.array(z.string().min(1)).min(1).describe('Recipient addresses or @listname references');
const attachments = z
  .array(
    z.object({
      filename: z.string().min(1).max(255),
      contentBase64: z.string(),
      contentType: z.string().min(1).max(255).optional(),
    }),
  )
  .optional()
  .describe('Attachments with Base64 content; filename and content type are checked for header injection');

const messageFields = {
  to: recipients,
  cc: z.array(z.string().min(1)).optional(),
  bcc: z.array(z.string().min(1)).optional(),
  subject: z.string().max(2000).optional(),
  text: z.string().optional(),
  html: z.string().optional(),
  attachments,
};

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(error: unknown, service: ToolMailService): CallToolResult {
  return { content: [{ type: 'text', text: service.sanitize(error) }], isError: true };
}

export function registerTools(server: McpServer, service: ToolMailService): void {
  server.registerTool(
    'list_accounts',
    {
      description:
        'List all configured mail accounts (names only; no credentials). This is the only tool without an account parameter.',
      inputSchema: {},
    },
    async () => {
      try {
        const names = service.accounts();
        return ok({ accounts: names.map((name) => ({ name })) });
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'list_mailboxes',
    {
      description: 'List the IMAP mailbox folders of an account (path, name, delimiter, flags, special use).',
      inputSchema: { account },
    },
    async (args) => {
      try {
        return ok(await service.listFolders(args.account));
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'search_messages',
    {
      description:
        'Search message metadata (UID, subject, from, to, date, flags) without loading message bodies. Results are newest first.',
      inputSchema: {
        account,
        mailbox: mailbox.describe('Mailbox to search (default: INBOX)'),
        from: z.string().optional(),
        to: z.string().optional(),
        subject: z.string().optional(),
        since: z.string().optional().describe('Only messages received on or after this date (ISO 8601)'),
        unseen: z.boolean().optional().describe('Only unread messages'),
        limit: z.number().int().min(1).max(500).default(50),
      },
    },
    async (args) => {
      try {
        return ok(await service.searchMessages(args.account, args));
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'read_message',
    {
      description:
        'Read one message by UID: subject, text, HTML, headers and attachment metadata. Attachment contents are not returned.',
      inputSchema: { account, mailbox, uid },
    },
    async (args) => {
      try {
        return ok(await service.readMessage(args.account, args.mailbox, args.uid));
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'create_draft',
    {
      description:
        'Create a MIME draft in the account drafts folder without sending anything. Recipient policy applies by default (security.send.applyToDrafts); use dryRun on send_message to preview instead.',
      inputSchema: { account, ...messageFields },
    },
    async (args) => {
      try {
        return ok(await service.createDraft(args.account, args));
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'create_reply_draft',
    {
      description:
        'Create a reply DRAFT to an existing message (by mailbox + UID) in the account drafts folder with In-Reply-To/References threading headers; it never sends anything (no SMTP). To is the original sender(s); subject defaults to "Re: …", the original text is quoted by default (quote=false disables), and includeCc=true additionally copies the original Cc minus the account own address and the sender. Recipient policy applies like create_draft (security.send.applyToDrafts, allowSelf covers self-replies). Use send_message to actually send a reply.',
      inputSchema: {
        account,
        mailbox,
        uid,
        text: z.string().describe('Reply text'),
        html: z.string().optional().describe('Optional HTML version of the reply'),
        subject: z.string().max(2000).optional().describe('Subject override; defaults to "Re: <original subject>"'),
        includeCc: z.boolean().default(false).describe('Copy the original Cc (minus own address and sender) into the reply draft'),
        quote: z.boolean().default(true).describe('Append the original message text as a quoted block'),
      },
    },
    async (args) => {
      try {
        return ok(
          await service.createReplyDraft(args.account, args.mailbox, args.uid, {
            text: args.text,
            html: args.html,
            subject: args.subject,
            includeCc: args.includeCc,
            quote: args.quote,
          }),
        );
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'send_message',
    {
      description:
        'Send a message via SMTP. DENY BY DEFAULT: only addresses allowed by the configured recipient policy are accepted; deny rules always win. The From address is always the account identity and cannot be supplied. Use dryRun=true to get a policy decision and preview without connecting to any server or sending mail.',
      inputSchema: {
        account,
        ...messageFields,
        dryRun: z.boolean().default(false).describe('Only check policy and return a preview; no network access, no send'),
      },
    },
    async (args) => {
      try {
        return ok(await service.sendMessage(args.account, args, args.dryRun));
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'mark_message',
    {
      description:
        'Add or remove message flags. Allowed flags: \\Seen, \\Flagged, \\Answered. Deletion via \\Deleted is not permitted; use delete_message.',
      inputSchema: {
        account,
        mailbox,
        uid,
        add: z.array(z.enum(['\\Seen', '\\Flagged', '\\Answered'])).optional(),
        remove: z.array(z.enum(['\\Seen', '\\Flagged', '\\Answered'])).optional(),
      },
    },
    async (args) => {
      try {
        return ok(await service.setFlags(args.account, args.mailbox, args.uid, { add: args.add, remove: args.remove }));
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'move_message',
    {
      description: 'Move a message by UID to another IMAP mailbox of the same account.',
      inputSchema: { account, mailbox, uid, destination: z.string().min(1).max(255) },
    },
    async (args) => {
      try {
        return ok(await service.moveMessage(args.account, args.mailbox, args.uid, args.destination));
      } catch (error) {
        return fail(error, service);
      }
    },
  );

  server.registerTool(
    'delete_message',
    {
      description:
        'Permanently delete (UID EXPUNGE) a message by UID. Disabled by default; requires allowDelete=true and the IMAP UIDPLUS capability.',
      inputSchema: { account, mailbox, uid },
    },
    async (args) => {
      try {
        return ok(await service.deleteMessage(args.account, args.mailbox, args.uid));
      } catch (error) {
        return fail(error, service);
      }
    },
  );
}
