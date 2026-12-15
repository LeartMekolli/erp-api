import type { Prisma } from '../generated/prisma/client';
import { newId } from '../common/ids/uuid';
import type { PrismaService } from '../database/prisma.service';

// Demo chat for the demo workspace (Chat spec, Seed): on one demo order a team, a partner and a customer
// conversation (mentions, a thread, reactions, an attachment, a pin, an edited and a deleted message), a staff
// DM, a staff group with system lines, and a DM with Northcast Foundry. The demo owner follows the first
// order's conversations and not the second's, and has unread messages in the DM, the group and the customer
// conversation (whose last message is the buyer's, unanswered).

const OWNER_ROLE = 'owner';
const LEAD_EMAIL = 'lead@demo.example.test';
const FLOOR_EMAIL = 'floor@demo.example.test';
const NORTHCAST = 'Northcast Foundry';
const MINUTE = 60_000;

type Row = Prisma.ChatMessageCreateManyInput & { id: string; createdAt: Date };
type Tx = Prisma.TransactionClient;

export interface ChatSeed {
  /** Messages and system lines written now; 0 when the workspace already had chat messages. */
  messages: number;
}

/**
 * The messages of one conversation, oldest first. Every message gets a new id (uuid v7, so ids grow with the
 * order they are made in) and a strictly later time than the one before, which keeps the history's order by
 * time and id the same, and makes the last message's time the conversation's `last_message_at`.
 */
class Room {
  readonly rows: Row[] = [];
  private lastAt = 0;

  constructor(
    readonly conversationId: string,
    private readonly now: number,
  ) {}

  private at(minutesAgo: number): Date {
    const at = this.now - minutesAgo * MINUTE;
    if (at <= this.lastAt) throw new Error(`Chat seed: messages of ${this.conversationId} are not in time order`);
    this.lastAt = at;
    return new Date(at);
  }

  say(authorUserId: string, body: string, minutesAgo: number, extra: Partial<Row> = {}): Row {
    const row: Row = {
      id: newId(),
      conversationId: this.conversationId,
      kind: 'user',
      authorUserId,
      body,
      createdAt: this.at(minutesAgo),
      ...extra,
    };
    this.rows.push(row);
    return row;
  }

  /** A reply in the thread under `root`. It is outside the main timeline. */
  reply(root: Row, authorUserId: string, body: string, minutesAgo: number): Row {
    const row = this.say(authorUserId, body, minutesAgo, { threadRootId: root.id });
    root.threadReplyCount = (root.threadReplyCount ?? 0) + 1;
    root.threadLastReplyAt = row.createdAt;
    return row;
  }

  system(event: string, minutesAgo: number, fields: { actor?: string; subject?: string; oldTitle?: string; newTitle?: string }): Row {
    const row: Row = {
      id: newId(),
      conversationId: this.conversationId,
      kind: 'system',
      body: '',
      systemEvent: event,
      systemActorUserId: fields.actor ?? null,
      systemSubjectUserId: fields.subject ?? null,
      systemOldTitle: fields.oldTitle ?? null,
      systemNewTitle: fields.newTitle ?? null,
      createdAt: this.at(minutesAgo),
    };
    this.rows.push(row);
    return row;
  }

  edited(row: Row, afterMinutes: number): void {
    row.editedAt = new Date(row.createdAt.getTime() + afterMinutes * MINUTE);
  }

  /** Deleting clears the text and keeps the place. */
  deleted(row: Row, afterMinutes: number): void {
    row.body = '';
    row.deletedAt = new Date(row.createdAt.getTime() + afterMinutes * MINUTE);
  }

  /** The newest message of the main timeline, which is what the conversation lists as its last. */
  get last(): Row {
    const main = this.rows.filter((row) => !row.threadRootId);
    return main[main.length - 1];
  }

  get first(): Row {
    return this.rows[0];
  }
}

const mention = (userId: string) => `<@${userId}>`;

/**
 * Seeds the demo chat into one workspace, after the demo orders. Idempotent: it does nothing when any
 * non-system message exists. The order conversations are the ones the database made with the orders and
 * jobs (never created here); only the direct conversations and the group are inserted. Needs the demo
 * owner (the workspace's first owner), the floor and the lead staff of `seed-staff.ts`, Northcast Foundry
 * from `seed-partners.ts`, and a demo order that a partner took a job of and whose customer has a person.
 * Without an owner (it exists only once the invitation is accepted, unless `DEMO_PASSWORD` is set) it
 * writes nothing, so run the seed again after that.
 */
export async function seedChat(prisma: PrismaService, tenantId: string): Promise<ChatSeed> {
  return prisma.inTenant(tenantId, async (tx) => {
    if ((await tx.chatMessage.count({ where: { kind: 'user' } })) > 0) return { messages: 0 };

    const owner = await tx.user.findFirst({
      where: { kind: 'staff', status: 'active', roles: { some: { role: { name: OWNER_ROLE, isSystem: true } } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!owner) return { messages: 0 };
    const lead = await staffByEmail(tx, LEAD_EMAIL);
    const floor = await staffByEmail(tx, FLOOR_EMAIL);

    const northcast = await tx.partner.findFirstOrThrow({ where: { name: NORTHCAST } });
    const nora = await personOf(tx, 'partner', northcast.id);
    if (!nora) throw new Error(`Chat seed needs a person of ${NORTHCAST}; seed the partners first`);

    // The first order a partner took a job of, whose customer has a person to write as the buyer.
    const partnerRooms = await tx.chatConversation.findMany({
      where: { kind: 'order_partner' },
      orderBy: [{ order: { number: 'asc' } }, { id: 'asc' }],
      select: { id: true, orderId: true, partnerId: true, order: { select: { customerId: true } } },
    });
    let target: { partnerRoom: string; orderId: string; partnerId: string; buyerId: string; partnerPersonId: string } | null = null;
    for (const room of partnerRooms) {
      if (!room.orderId || !room.partnerId || !room.order) continue;
      const buyerId = await personOf(tx, 'customer', room.order.customerId);
      const partnerPersonId = await personOf(tx, 'partner', room.partnerId);
      if (buyerId && partnerPersonId) {
        target = { partnerRoom: room.id, orderId: room.orderId, partnerId: room.partnerId, buyerId, partnerPersonId };
        break;
      }
    }
    if (!target) throw new Error('Chat seed needs a demo order with a partner job and a customer person; seed the demo orders first');

    const teamRoom = await tx.chatConversation.findFirstOrThrow({ where: { kind: 'order_team', orderId: target.orderId } });
    const customerRoom = await tx.chatConversation.findFirstOrThrow({ where: { kind: 'order_customer', orderId: target.orderId } });
    // A second order, whose team conversation the owner does not follow.
    const otherTeamRoom = await tx.chatConversation.findFirstOrThrow({
      where: { kind: 'order_team', orderId: { not: target.orderId } },
      orderBy: [{ order: { number: 'asc' } }, { id: 'asc' }],
    });
    const design = await tx.fileVersion.findFirst({
      where: { status: { notIn: ['pending', 'completing'] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!design) throw new Error('Chat seed needs a stored file version for the attachment; seed the catalog first');

    const now = Date.now();
    const rooms: Room[] = [];
    const room = (conversationId: string): Room => {
      const made = new Room(conversationId, now);
      rooms.push(made);
      return made;
    };
    const mentions: Prisma.ChatMentionCreateManyInput[] = [];
    const reactions: Prisma.ChatReactionCreateManyInput[] = [];
    const states: Prisma.ChatUserStateCreateManyInput[] = [];
    const threadStates: Prisma.ChatThreadStateCreateManyInput[] = [];
    const reacted = (message: Row, userId: string, emoji: string, afterMinutes: number) =>
      reactions.push({ messageId: message.id, userId, emoji, createdAt: new Date(message.createdAt.getTime() + afterMinutes * MINUTE) });
    const readTo = (conversationId: string, userId: string, pointer: Row | null, follow?: 'wrote' | 'mentioned' | 'manual') =>
      states.push({
        conversationId,
        userId,
        lastReadMessageId: pointer?.id ?? null,
        lastReadAt: pointer?.createdAt ?? null,
        following: follow !== undefined,
        followReason: follow ?? null,
      });

    // The two direct conversations and the group are new; the pair key is the two ids, sorted.
    const directKey = (a: string, b: string) => [a, b].sort().join(':');
    const dm = await tx.chatConversation.create({ data: { kind: 'direct', directKey: directKey(owner.id, lead.id), createdByUserId: lead.id } });
    const partnerDm = await tx.chatConversation.create({ data: { kind: 'direct', directKey: directKey(owner.id, nora), createdByUserId: owner.id } });
    const group = await tx.chatConversation.create({ data: { kind: 'group', title: 'Casting floor', createdByUserId: owner.id } });

    // Team conversation of the first order: a thread, a mention, an order reference, reactions, a pin, an edit and a delete.
    const team = room(teamRoom.id);
    const approved = team.say(owner.id, 'The customer approved the matte finish, so the cast can go ahead.', 300);
    const wax = team.say(lead.id, 'The wax pattern run is booked for Wednesday morning.', 280);
    team.edited(wax, 4);
    const slip = team.say(owner.id, 'Wrong order, ignore this.', 270);
    team.deleted(slip, 1);
    const sprue = team.say(
      owner.id,
      `${mention(lead.id)} can you check the sprue layout? Same setup as <#order:${otherTeamRoom.orderId}>.`,
      240,
    );
    mentions.push({ messageId: sprue.id, userId: lead.id });
    const check = team.reply(sprue, lead.id, 'Layout looks fine, I added two vents on the thin wall.', 230);
    const go = team.reply(sprue, owner.id, 'Thanks, going ahead with that.', 220);
    const poured = team.say(lead.id, 'Trees are on the rack and the pour is booked for Thursday.', 200);
    reacted(approved, owner.id, '👍', 2);
    reacted(approved, lead.id, '👍', 3);
    reacted(wax, owner.id, '✅', 5);
    threadStates.push(
      { rootMessageId: sprue.id, userId: lead.id, lastReadMessageId: check.id, following: true },
      { rootMessageId: sprue.id, userId: owner.id, lastReadMessageId: go.id, following: true },
    );
    readTo(team.conversationId, owner.id, poured, 'wrote');
    readTo(team.conversationId, lead.id, poured, 'wrote');

    // The second order's team conversation: the lead follows it, the owner does not.
    const otherTeam = room(otherTeamRoom.id);
    const other = otherTeam.say(lead.id, 'Polishing for this one waits on the new mop heads.', 120);
    readTo(otherTeam.conversationId, lead.id, other, 'wrote');

    // The partner conversation: the design file goes to the foundry, who confirms; staff have the last word.
    const toPartner = room(target.partnerRoom);
    const sent = toPartner.say(owner.id, 'Here is the design file and the gating reference for this order. Can you confirm the casting slot?', 180);
    toPartner.say(target.partnerPersonId, 'Received. We can pour on Thursday and ship by Monday.', 170);
    const thanks = toPartner.say(owner.id, 'Perfect, thank you.', 160);
    readTo(toPartner.conversationId, owner.id, thanks, 'wrote');

    // The customer conversation: the buyer asks and nobody has answered, so it waits in the inbox.
    const toCustomer = room(customerRoom.id);
    const update = toCustomer.say(owner.id, 'Your order is in production and still on track for the promised date.', 150);
    const question = toCustomer.say(target.buyerId, 'Thanks. Can the engraving be a little smaller than the proof showed?', 90);
    readTo(toCustomer.conversationId, owner.id, update, 'wrote');

    // Staff DM: two messages the owner has read, then two they have not.
    const talk = room(dm.id);
    talk.say(lead.id, 'Morning. Did the new nylon batch come in?', 400);
    const answered = talk.say(owner.id, 'Yes, it is on the shelf by the door.', 380);
    talk.say(lead.id, 'Can you look at the polishing queue before three?', 50);
    const lastTalk = talk.say(lead.id, 'The brass rings are the ones that cannot slip.', 45);
    readTo(talk.conversationId, owner.id, answered);
    readTo(talk.conversationId, lead.id, lastTalk);

    // Staff DM with the foundry's person: the owner wrote last.
    const foundry = room(partnerDm.id);
    foundry.say(owner.id, 'Nora, can the foundry take two more rush pours this week?', 600);
    foundry.say(nora, 'Yes, as long as the wax arrives by Tuesday.', 580);
    const rush = foundry.say(owner.id, 'It will. I will send the order numbers today.', 560);
    readTo(foundry.conversationId, owner.id, rush);
    readTo(foundry.conversationId, nora, rush);

    // The staff group: created by the owner, the floor member added later, then renamed. The owner has not
    // read the last two messages.
    const floorGroup = room(group.id);
    floorGroup.system('group_created', 500, { actor: owner.id });
    floorGroup.say(owner.id, 'This is where we plan the pour days.', 495);
    floorGroup.system('member_added', 490, { actor: owner.id, subject: floor.id });
    const hello = floorGroup.say(floor.id, 'Hi all. I can cover the molds on Thursday.', 480);
    floorGroup.system('renamed', 470, { actor: owner.id, oldTitle: 'Foundry floor', newTitle: 'Casting floor' });
    floorGroup.say(lead.id, 'Pour is at two. Please have the flasks ready by one.', 70);
    const lastGroup = floorGroup.say(lead.id, 'Gloves and face shields at the door, please.', 65);
    readTo(floorGroup.conversationId, owner.id, hello);
    readTo(floorGroup.conversationId, lead.id, lastGroup);
    readTo(floorGroup.conversationId, floor.id, hello);

    // Members. The floor member joined the group when the system line says so.
    await tx.chatMember.createMany({
      data: [
        { conversationId: dm.id, userId: owner.id, addedByUserId: null, joinedAt: talkStart(talk) },
        { conversationId: dm.id, userId: lead.id, addedByUserId: null, joinedAt: talkStart(talk) },
        { conversationId: partnerDm.id, userId: owner.id, joinedAt: talkStart(foundry) },
        { conversationId: partnerDm.id, userId: nora, addedByUserId: owner.id, joinedAt: talkStart(foundry) },
        { conversationId: group.id, userId: owner.id, joinedAt: talkStart(floorGroup) },
        { conversationId: group.id, userId: lead.id, addedByUserId: owner.id, joinedAt: talkStart(floorGroup) },
        { conversationId: group.id, userId: floor.id, addedByUserId: owner.id, joinedAt: floorGroup.rows[2].createdAt },
      ],
    });

    const all = rooms.flatMap((one) => one.rows);
    await tx.chatMessage.createMany({ data: all });
    await tx.chatMessageAttachment.create({ data: { messageId: sent.id, fileVersionId: design.id, position: 0 } });
    await tx.chatMention.createMany({ data: mentions });
    await tx.chatReaction.createMany({ data: reactions });
    await tx.chatPin.create({ data: { conversationId: team.conversationId, messageId: approved.id, pinnedByUserId: owner.id, createdAt: new Date(approved.createdAt.getTime() + MINUTE) } });
    await tx.chatSaved.create({ data: { userId: owner.id, messageId: approved.id, createdAt: new Date(approved.createdAt.getTime() + 2 * MINUTE) } });
    await tx.chatUserState.createMany({ data: states });
    await tx.chatThreadState.createMany({ data: threadStates });

    // The conversation's last message and its time, as the services keep them. Every conversation starts a
    // minute before its first message, the ones the database made with the orders included (made just now).
    for (const one of rooms) {
      const last = one.last;
      await tx.chatConversation.update({
        where: { id: one.conversationId },
        data: {
          lastMessageId: last.id,
          lastMessageAt: last.createdAt,
          createdAt: talkStart(one),
          ...(one.conversationId === customerRoom.id ? { unansweredSince: question.createdAt } : {}),
        },
      });
    }

    return { messages: all.length };
  });
}

/** A direct or group conversation starts a minute before its first message. */
function talkStart(one: Room): Date {
  return new Date(one.first.createdAt.getTime() - MINUTE);
}

async function staffByEmail(tx: Tx, email: string): Promise<{ id: string }> {
  const user = await tx.user.findFirst({ where: { email, kind: 'staff', status: 'active' }, select: { id: true } });
  if (!user) throw new Error(`Chat seed needs ${email}; seed the staff first`);
  return user;
}

/** An active person of a partner or customer; the same one every run. */
async function personOf(tx: Tx, organisationType: 'partner' | 'customer', organisationId: string): Promise<string | null> {
  const membership = await tx.organisationMembership.findFirst({
    where: { organisationType, organisationId, user: { is: { kind: organisationType, status: 'active' } } },
    orderBy: { id: 'asc' },
    select: { userId: true },
  });
  return membership?.userId ?? null;
}
