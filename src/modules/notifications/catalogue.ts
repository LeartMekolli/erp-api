import type { TenantPermission } from '../identity/permissions';
import type { PartnerRole } from '../partners/partner-roles';

/** Who a notification reaches, resolved server-side (D71, plan N4). */
export type Audience =
  | { kind: 'invitee' }
  | { kind: 'user' }
  | { kind: 'permission'; permission: TenantPermission }
  /** The user who uploaded the file version the notification is about. */
  | { kind: 'uploader' }
  /** The people of the partner the job assignment or payout is for; with `minRole`, only those of that role or higher. */
  | { kind: 'partner'; minRole?: PartnerRole }
  /** The people of the customer the order is for. */
  | { kind: 'customer' };

export interface VariableSpec {
  /** Shown by the template preview. */
  sample: string;
  /** Sealed at rest and never shown in the feed (plan N2). */
  secret?: true;
  /** Rendered as a link in HTML email, when it is http(s). */
  url?: true;
  /** A template override must use it. */
  required?: true;
}

export interface EventDefinition {
  audience: Audience;
  channels: readonly ('email' | 'feed')[];
  subjectType:
    | 'invitation'
    | 'customer_invitation'
    | 'partner_invitation'
    | 'partner'
    | 'job_assignment'
    | 'user'
    | 'file_version'
    | 'material'
    | 'customer'
    | 'credit_campaign'
    | 'order'
    | 'payout'
    | 'tenant';
  variables: Record<string, VariableSpec>;
  defaults: { en: { subject: string; body: string } };
}

/**
 * Every notification the system can raise (D71): who it reaches, where, which
 * variables its templates may use, and the repo's default wording. Tenants
 * override the wording (D69); nothing else here is configurable.
 */
export const EVENTS = {
  'user.invited': {
    audience: { kind: 'invitee' },
    channels: ['email'],
    subjectType: 'invitation',
    variables: {
      tenant_name: { sample: 'Acme Print' },
      link: { sample: 'https://acme.example/accept-invitation#token=sample', secret: true, url: true, required: true },
    },
    defaults: {
      en: {
        subject: 'You are invited to {{ tenant_name }}',
        body:
          'Hello,\n\nYou have been invited to join {{ tenant_name }}. Choose a password to accept:\n\n{{ link }}\n\n' +
          'The link works once and expires in 7 days. If you did not expect this invitation, you can ignore this email.',
      },
    },
  },
  'customer.invited': {
    audience: { kind: 'invitee' },
    channels: ['email'],
    subjectType: 'customer_invitation',
    variables: {
      tenant_name: { sample: 'Acme Print' },
      customer_name: { sample: 'Luna Jewels' },
      link: { sample: 'https://shop.acme.example/accept-invitation#token=sample', secret: true, url: true, required: true },
    },
    defaults: {
      en: {
        subject: 'You are invited to order for {{ customer_name }} from {{ tenant_name }}',
        body:
          'Hello,\n\nYou have been invited to order for {{ customer_name }} from {{ tenant_name }}. Accept here:\n\n{{ link }}\n\n' +
          'The link works once and expires in 7 days. If you did not expect this invitation, you can ignore this email.',
      },
    },
  },
  'partner.invited': {
    audience: { kind: 'invitee' },
    channels: ['email'],
    subjectType: 'partner_invitation',
    variables: {
      tenant_name: { sample: 'Acme Print' },
      partner_name: { sample: 'CastCo' },
      link: { sample: 'https://acme.example/accept-invitation#token=sample', secret: true, url: true, required: true },
    },
    defaults: {
      en: {
        subject: 'You are invited to work for {{ tenant_name }} as {{ partner_name }}',
        body:
          'Hello,\n\nYou have been invited to take on production jobs from {{ tenant_name }} for {{ partner_name }}. Accept here:\n\n{{ link }}\n\n' +
          'The link works once and expires in 7 days. If you did not expect this invitation, you can ignore this email.',
      },
    },
  },
  'auth.password_reset_requested': {
    audience: { kind: 'user' },
    channels: ['email'],
    subjectType: 'user',
    variables: {
      tenant_name: { sample: 'Acme Print' },
      user_name: { sample: 'Ada Lovelace' },
      link: { sample: 'https://acme.example/reset-password#token=sample', secret: true, url: true, required: true },
    },
    defaults: {
      en: {
        subject: 'Reset your {{ tenant_name }} password',
        body:
          'Hello {{ user_name }},\n\nSomeone asked to reset your password for {{ tenant_name }}. Choose a new one here:\n\n' +
          '{{ link }}\n\nThe link works once and expires in 1 hour. If you did not ask for this, ignore this email; ' +
          'your password stays the same.',
      },
    },
  },
  'user.joined': {
    audience: { kind: 'permission', permission: 'user.invite' },
    channels: ['email', 'feed'],
    subjectType: 'user',
    variables: {
      user_name: { sample: 'Ada Lovelace' },
      user_email: { sample: 'ada@acme.example' },
    },
    defaults: {
      en: {
        subject: '{{ user_name }} joined your workspace',
        body: '{{ user_name }} ({{ user_email }}) accepted their invitation and can now sign in.',
      },
    },
  },
  // An export a staff member asked for is ready, or failed (Reporting 2 spec); only they are told.
  'report.export_ready': {
    audience: { kind: 'user' },
    channels: ['feed'],
    subjectType: 'user',
    variables: {
      export_id: { sample: '01900000-0000-7000-8000-000000000001' },
      kind: { sample: 'orders' },
    },
    defaults: {
      en: {
        subject: 'Your export is ready',
        body: 'Your {{ kind }} export is ready to download for the next 30 days.',
      },
    },
  },
  // A recipient of a monthly schedule hears once its month's files are all ready (Orders 3 spec, goal 10).
  'export.scheduled_ready': {
    audience: { kind: 'user' },
    channels: ['email', 'feed'],
    subjectType: 'user',
    variables: {
      schedule: { sample: 'accounting' },
      month: { sample: '2026-10' },
      exports: { sample: 'accounting_invoices: 01900000-0000-7000-8000-000000000001' },
    },
    defaults: {
      en: {
        subject: 'The {{ schedule }} exports for {{ month }} are ready',
        body: 'The {{ schedule }} exports for {{ month }} are ready to download from your exports for the next 30 days:\n\n{{ exports }}',
      },
    },
  },
  'report.export_failed': {
    audience: { kind: 'user' },
    channels: ['feed'],
    subjectType: 'user',
    variables: {
      export_id: { sample: '01900000-0000-7000-8000-000000000001' },
      kind: { sample: 'orders' },
    },
    defaults: {
      en: {
        subject: 'Your export failed',
        body: 'Your {{ kind }} export could not be made. Open it to see why.',
      },
    },
  },
  'user.roles_changed': {
    audience: { kind: 'user' },
    channels: ['email', 'feed'],
    subjectType: 'user',
    variables: {
      user_name: { sample: 'Ada Lovelace' },
      roles: { sample: 'owner, member' },
    },
    defaults: {
      en: {
        subject: 'Your roles have changed',
        body:
          'Hello {{ user_name }},\n\nYour roles are now: {{ roles }}.\n\n' +
          'If you did not expect this change, contact your workspace owner.',
      },
    },
  },
  'user.reactivated': {
    audience: { kind: 'user' },
    channels: ['email'],
    subjectType: 'user',
    variables: {
      user_name: { sample: 'Ada Lovelace' },
      workspace_name: { sample: 'Acme Workshop' },
    },
    defaults: {
      en: {
        subject: 'You can sign in to {{ workspace_name }} again',
        body: 'Hi {{ user_name }}, your account in {{ workspace_name }} is active again. Sign in with your usual password.',
      },
    },
  },
  // Raised by the measurement job once a version is checksummed and measured (plan S10), only when it has measures.
  'file.measured': {
    audience: { kind: 'uploader' },
    channels: ['email', 'feed'],
    subjectType: 'file_version',
    variables: {
      file_name: { sample: 'poster-a2.pdf' },
      measures: { sample: 'page_count: 3 count' },
    },
    defaults: {
      en: {
        subject: '{{ file_name }} is ready',
        body: 'Your file {{ file_name }} has been checked and measured.\n\nMeasures: {{ measures }}',
      },
    },
  },
  // Raised once, when a partner's owner says its setup is done (Partners spec, goal 17).
  'partner.submitted': {
    audience: { kind: 'permission', permission: 'partner.write' },
    channels: ['email', 'feed'],
    subjectType: 'partner',
    variables: {
      partner_name: { sample: 'CastCo' },
    },
    defaults: {
      en: {
        subject: '{{ partner_name }} is ready for approval',
        body:
          '{{ partner_name }} has finished setting up what it can do, how much it can take and which options it offers.\n\n' +
          'Check its setup and signed agreement, then approve it so it can be offered jobs.',
      },
    },
  },
  // A job offered to a partner, to accept or decline before the deadline (Partners spec, goal 10).
  // Never names the customer.
  'partner.job.offered': {
    audience: { kind: 'partner' },
    channels: ['email', 'feed'],
    subjectType: 'job_assignment',
    variables: {
      product_name: { sample: 'Custom cast part' },
      quantity: { sample: '10' },
      expires_at: { sample: '2026-10-25T18:00:00.000Z' },
    },
    defaults: {
      en: {
        subject: 'New job offer: {{ quantity }} × {{ product_name }}',
        body: 'You have been offered a job of {{ quantity }} × {{ product_name }}.\n\nAccept or decline it before {{ expires_at }}; after that the offer lapses.',
      },
    },
  },
  // A job a customer sent the partner directly: it is the partner's at once (goal 11).
  'partner.job.direct': {
    audience: { kind: 'partner' },
    channels: ['email', 'feed'],
    subjectType: 'job_assignment',
    variables: {
      product_name: { sample: 'Custom cast part' },
      quantity: { sample: '10' },
    },
    defaults: {
      en: {
        subject: 'New job: {{ quantity }} × {{ product_name }}',
        body: 'A customer picked you for a job of {{ quantity }} × {{ product_name }}. It is yours: you will find it under your jobs.',
      },
    },
  },
  // A job staff moved to the partner mid-way: it is the partner's at once (P16).
  'partner.job.reassigned': {
    audience: { kind: 'partner' },
    channels: ['email', 'feed'],
    subjectType: 'job_assignment',
    variables: {
      product_name: { sample: 'Custom cast part' },
      quantity: { sample: '10' },
    },
    defaults: {
      en: {
        subject: 'Job moved to you: {{ quantity }} × {{ product_name }}',
        body: 'A job of {{ quantity }} × {{ product_name }} was moved to you. It is yours: you will find it under your jobs.',
      },
    },
  },
  // Pieces the partner had finished its part of, sent back to it by a fail or a correction at a later
  // workspace step (partner step rules spec, part 3). Never names the customer.
  'partner.job.reworked': {
    audience: { kind: 'partner' },
    channels: ['email', 'feed'],
    subjectType: 'job_assignment',
    variables: {
      product_name: { sample: 'Custom cast part' },
      quantity: { sample: '10' },
      pieces: { sample: '2' },
    },
    defaults: {
      en: {
        subject: '{{ pieces }} pieces of {{ product_name }} came back for rework',
        body: '{{ pieces }} of the {{ quantity }} × {{ product_name }} you finished came back to you to be redone. You will find them under the job.',
      },
    },
  },
  'partner.job.declined': {
    audience: { kind: 'permission', permission: 'partner.assign' },
    channels: ['email', 'feed'],
    subjectType: 'job_assignment',
    variables: {
      partner_name: { sample: 'CastCo' },
      product_name: { sample: 'Custom cast part' },
      quantity: { sample: '10' },
    },
    defaults: {
      en: {
        subject: '{{ partner_name }} declined {{ quantity }} × {{ product_name }}',
        body: '{{ partner_name }} declined the job of {{ quantity }} × {{ product_name }}. It needs a partner again.',
      },
    },
  },
  'partner.job.expired': {
    audience: { kind: 'permission', permission: 'partner.assign' },
    channels: ['email', 'feed'],
    subjectType: 'job_assignment',
    variables: {
      partner_name: { sample: 'CastCo' },
      product_name: { sample: 'Custom cast part' },
      quantity: { sample: '10' },
    },
    defaults: {
      en: {
        subject: 'The offer to {{ partner_name }} for {{ quantity }} × {{ product_name }} lapsed',
        body: '{{ partner_name }} did not answer the offer of {{ quantity }} × {{ product_name }} in time. It needs a partner again.',
      },
    },
  },
  // Raised once a day by the price feed job for a feed material with no fresh price (Catalog spec B5, B6).
  'material.price.stale': {
    audience: { kind: 'permission', permission: 'catalog.write' },
    channels: ['email', 'feed'],
    subjectType: 'material',
    variables: {
      material_name: { sample: 'Silver 925' },
      reason: { sample: 'The last feed price is from 2026-10-20T05:00:00.000Z, older than 48 hours.' },
    },
    defaults: {
      en: {
        subject: '{{ material_name }} has no fresh price',
        body:
          '{{ reason }}\n\nUntil a fresh feed price arrives, {{ material_name }} uses its last feed price or its ' +
          'fallback price. Check the fallback, or override the price by hand.',
      },
    },
  },
  // The customer's own orders (Orders spec, goal 16): never a partner, a cost or a margin.
  'order.placed': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
    },
    defaults: {
      en: {
        subject: 'Order {{ number }} is placed',
        body: 'Thank you: order {{ number }} is placed and in production. We will tell you when it ships.',
      },
    },
  },
  // Once per order and customer-facing step name, on plans with progress emails (Workflow 2 spec, goals 15–20).
  'order.progress': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      step: { sample: 'Casting' },
    },
    defaults: {
      en: {
        subject: 'Order {{ number }}: {{ step }} is done',
        body: 'Your order {{ number }} has moved on: {{ step }} is done.',
      },
    },
  },
  'order.shipped': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      courier: { sample: 'DHL' },
      tracking: { sample: 'JD014600006281234567' },
    },
    defaults: {
      en: {
        subject: 'Order {{ number }} has shipped',
        body: 'Order {{ number }} is on its way.\n\nCourier: {{ courier }}\nTracking: {{ tracking }}',
      },
    },
  },
  'order.delivered': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
    },
    defaults: {
      en: {
        subject: 'Order {{ number }} is delivered',
        body: 'Order {{ number }} has been delivered. Thank you for ordering with us.',
      },
    },
  },
  // Only when staff cancel the whole order: a customer who cancels knows already.
  'order.cancelled': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      reason: { sample: 'The material is no longer available' },
    },
    defaults: {
      en: {
        subject: 'Order {{ number }} is cancelled',
        body: 'We have cancelled order {{ number }}.\n\nReason: {{ reason }}',
      },
    },
  },
  // Staff hear of each new order, from any channel.
  'order.received': {
    audience: { kind: 'permission', permission: 'order.read' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      customer_name: { sample: 'Luna Jewels' },
    },
    defaults: {
      en: {
        subject: 'New order {{ number }} from {{ customer_name }}',
        body: '{{ customer_name }} placed order {{ number }}. Every line is in production.',
      },
    },
  },
  // Staff hear of each new claim, from the portal or staff (Orders 3 spec, goal 7).
  'claim.opened': {
    audience: { kind: 'permission', permission: 'order.read' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '12' },
      order_number: { sample: '1001' },
      customer_name: { sample: 'Luna Jewels' },
    },
    defaults: {
      en: {
        subject: 'Claim {{ number }} on order {{ order_number }}',
        body: '{{ customer_name }} has a claim on order {{ order_number }}: claim {{ number }} waits for a decision.',
      },
    },
  },
  // The customer hears of each decided line: the outcome and the reason it may see (Orders 3 spec, goal 7).
  'claim.decided': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '12' },
      order_number: { sample: '1001' },
      outcome: { sample: 'refunded' },
      reason: { sample: 'The cracks come from a fall.' },
    },
    defaults: {
      en: {
        subject: 'Your claim {{ number }} on order {{ order_number }}',
        body: 'We have decided on your claim {{ number }} on order {{ order_number }}.\n\nDecision: {{ outcome }}\n\n{{ reason }}',
      },
    },
  },
  // The customer hears when the pieces made again ship, as the claim's own parcel (Orders 3 spec, goal 7).
  'claim.remake_shipped': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '12' },
      order_number: { sample: '1001' },
      courier: { sample: 'DHL' },
      tracking: { sample: 'JD014600006281234567' },
    },
    defaults: {
      en: {
        subject: 'Your claim {{ number }}: the pieces made again have shipped',
        body: 'The pieces made again for your claim {{ number }} on order {{ order_number }} are on their way.\n\nCourier: {{ courier }}\nTracking: {{ tracking }}',
      },
    },
  },
  // A pay-first order waits for its payment (Payments spec, goal 13).
  'payment.requested': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      total: { sample: '119.00 EUR' },
      pay_url: { sample: 'https://pay.example/checkout/1' },
      pay_by: { sample: '2026-10-28T10:00:00.000Z' },
    },
    defaults: {
      en: {
        subject: 'Please pay for order {{ number }}',
        body:
          'Order {{ number }} is placed and starts as soon as it is paid: {{ total }}.\n\n' +
          'Pay here: {{ pay_url }}\n\nIf it is not paid by {{ pay_by }}, it is cancelled.',
      },
    },
  },
  'payment.received': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      amount: { sample: '119.00 EUR' },
    },
    defaults: {
      en: {
        subject: 'Payment received for order {{ number }}',
        body: 'Thank you: we have received {{ amount }} for order {{ number }}.',
      },
    },
  },
  'subscription.started': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      plan: { sample: 'Pro' },
      interval: { sample: 'month' },
      price: { sample: '29.00 EUR' },
    },
    defaults: {
      en: {
        subject: 'Welcome to {{ plan }}',
        body: 'Your {{ plan }} plan has started: {{ price }} a {{ interval }}. Its benefits apply from now on.',
      },
    },
  },
  'campaign.budget_used': {
    audience: { kind: 'permission', permission: 'plan.write' },
    channels: ['email', 'feed'],
    subjectType: 'credit_campaign',
    variables: {
      campaign: { sample: 'Launch' },
      budget: { sample: '25000' },
    },
    defaults: {
      en: {
        subject: 'Campaign {{ campaign }} has used its budget',
        body: 'Campaign {{ campaign }} has granted what its budget of {{ budget }} credits allows; customers who qualify now get nothing.',
      },
    },
  },
  // The workspace's AI spend this UTC month reached 80 % of its limit, then all of it (AI 1 spec).
  'ai.limit_nearly_used': {
    audience: { kind: 'permission', permission: 'settings.write' },
    channels: ['email', 'feed'],
    subjectType: 'tenant',
    variables: {
      limit: { sample: '20.00' },
      spent: { sample: '16.40' },
    },
    defaults: {
      en: {
        subject: "80 % of this month's AI limit is used",
        body: 'Staff AI has cost {{ spent }} USD this month, of a limit of {{ limit }} USD. Once it is used, asking the AI and the briefing stop until next month.',
      },
    },
  },
  'ai.limit_used': {
    audience: { kind: 'permission', permission: 'settings.write' },
    channels: ['email', 'feed'],
    subjectType: 'tenant',
    variables: {
      limit: { sample: '20.00' },
      spent: { sample: '20.10' },
    },
    defaults: {
      en: {
        subject: "This month's AI limit is used",
        body: 'Staff AI has cost {{ spent }} USD this month, reaching its limit of {{ limit }} USD. Asking the AI and the briefing stop until next month, or until a platform admin raises the limit.',
      },
    },
  },
  'credits.added': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      credits: { sample: '100' },
      source: { sample: 'pack' },
      expires_on: { sample: '2027-10-28' },
    },
    defaults: {
      en: {
        subject: '{{ credits }} credits added',
        body: '{{ credits }} credits have been added to your balance. They can be used until {{ expires_on }}.',
      },
    },
  },
  'subscription.changed': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      plan: { sample: 'Business' },
    },
    defaults: {
      en: {
        subject: 'You are now on {{ plan }}',
        body: 'Your plan is now {{ plan }}. Its prices and benefits apply from now on.',
      },
    },
  },
  'subscription.downgrade_scheduled': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      plan: { sample: 'Pro' },
      on: { sample: '2026-11-28' },
    },
    defaults: {
      en: {
        subject: 'Your plan changes to {{ plan }} on {{ on }}',
        body: 'Your plan changes to {{ plan }} on {{ on }}. Until then, you keep your current plan.',
      },
    },
  },
  'subscription.upgrade_failed': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      plan: { sample: 'Business' },
      portal_url: { sample: 'https://shop.example/billing', url: true },
    },
    defaults: {
      en: {
        subject: 'Your change to {{ plan }} did not go through',
        body:
          'We could not take the payment for your change to {{ plan }}, so your plan stays as it was.\n\n' +
          'Check your card and try again: {{ portal_url }}',
      },
    },
  },
  'subscription.payment_failed': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      plan: { sample: 'Pro' },
      portal_url: { sample: 'https://shop.example/billing', url: true },
    },
    defaults: {
      en: {
        subject: 'Payment for your {{ plan }} plan failed',
        body:
          'We could not take the payment for your {{ plan }} plan. You keep it while we try again.\n\n' +
          'Update your card here: {{ portal_url }}',
      },
    },
  },
  'subscription.ended': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      plan: { sample: 'Pro' },
    },
    defaults: {
      en: {
        subject: 'Your {{ plan }} plan has ended',
        body: 'Your {{ plan }} plan has ended, and you are on the free plan now. Orders placed before keep their prices.',
      },
    },
  },
  'subscription.ended.staff': {
    audience: { kind: 'permission', permission: 'payment.read' },
    channels: ['email', 'feed'],
    subjectType: 'customer',
    variables: {
      customer: { sample: 'Brightline' },
      plan: { sample: 'Pro' },
      pay_later: { sample: 'yes' },
    },
    defaults: {
      en: {
        subject: '{{ customer }} is back on the free plan',
        body: "{{ customer }}'s {{ plan }} plan has ended; they are on the free plan now. Pays later: {{ pay_later }}.",
      },
    },
  },
  'refund.made': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      amount: { sample: '119.00 EUR' },
    },
    defaults: {
      en: {
        subject: 'Refund for order {{ number }}',
        body: 'We have refunded {{ amount }} for order {{ number }}. It may take a few days to reach you.',
      },
    },
  },
  // The provider refused a refund: staff who refund give it back another way.
  'refund.failed': {
    audience: { kind: 'permission', permission: 'payment.refund' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      amount: { sample: '119.00 EUR' },
    },
    defaults: {
      en: {
        subject: 'A refund for order {{ number }} failed',
        body: 'The payment provider refused to refund {{ amount }} for order {{ number }}. Refund it another way.',
      },
    },
  },
  // A partner was paid what was due (Payments spec). Never names a customer or an order.
  'payout.paid': {
    // Only those who may open the partner's earnings.
    audience: { kind: 'partner', minRole: 'admin' },
    channels: ['email', 'feed'],
    subjectType: 'payout',
    variables: {
      amount: { sample: '480.00 EUR' },
      jobs: { sample: '3' },
    },
    defaults: {
      en: {
        subject: 'You have been paid {{ amount }}',
        body: 'We have sent you {{ amount }} for {{ jobs }} jobs. It reaches your account on the payment provider’s schedule.',
      },
    },
  },
  // A transfer to a partner was refused or reversed: what it paid is due again.
  'payout.failed': {
    audience: { kind: 'permission', permission: 'payment.payout' },
    channels: ['email', 'feed'],
    subjectType: 'payout',
    variables: {
      partner_name: { sample: 'CastCo' },
      amount: { sample: '480.00 EUR' },
      reason: { sample: 'The transfer was reversed by the payment provider.' },
    },
    defaults: {
      en: {
        subject: 'Paying {{ partner_name }} {{ amount }} failed',
        body: '{{ reason }}\n\nWhat it paid for is due again; pay {{ partner_name }} once the problem is solved.',
      },
    },
  },
  // Weekly: who has something due, and whether it can be paid yet.
  'payouts.reminder': {
    audience: { kind: 'permission', permission: 'payment.payout' },
    channels: ['email', 'feed'],
    subjectType: 'tenant',
    variables: {
      partners: { sample: 'CastCo: 480.00 EUR, ready to pay\nMetalWorks: 120.00 EUR, no ready payout account' },
    },
    defaults: {
      en: {
        subject: 'Partners to pay this week',
        body: 'These partners have money due:\n\n{{ partners }}',
      },
    },
  },
  // A shipped pay-later order is invoiced (Payments spec).
  'invoice.sent': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      total: { sample: '119.00 EUR' },
      invoice_url: { sample: 'https://pay.example/invoice/1' },
      due_on: { sample: '2026-11-27' },
    },
    defaults: {
      en: {
        subject: 'Invoice for order {{ number }}',
        body: 'Order {{ number }} has shipped. Your invoice of {{ total }} is due on {{ due_on }}.\n\nView and pay it here: {{ invoice_url }}',
      },
    },
  },
  'invoice.overdue': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      total: { sample: '119.00 EUR' },
      invoice_url: { sample: 'https://pay.example/invoice/1' },
      due_on: { sample: '2026-11-27' },
    },
    defaults: {
      en: {
        subject: 'Your invoice for order {{ number }} is overdue',
        body: 'Your invoice of {{ total }} for order {{ number }} was due on {{ due_on }}.\n\nPlease pay it here: {{ invoice_url }}',
      },
    },
  },
  // Staff who read payments hear of the same overdue invoice.
  'invoice.overdue.staff': {
    audience: { kind: 'permission', permission: 'payment.read' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      customer_name: { sample: 'Luna Jewels' },
      total: { sample: '119.00 EUR' },
      due_on: { sample: '2026-11-27' },
    },
    defaults: {
      en: {
        subject: 'Invoice for order {{ number }} is overdue',
        body: '{{ customer_name }} has not paid {{ total }} for order {{ number }}, due on {{ due_on }}.',
      },
    },
  },
  // The workshop the customer picked was suspended while the order waited for payment.
  'order.partner_lost': {
    audience: { kind: 'permission', permission: 'partner.assign' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
      line: { sample: '1' },
      partner_name: { sample: 'MetalWorks Ltd' },
    },
    defaults: {
      en: {
        subject: 'Order {{ number }}: line {{ line }} needs a partner',
        body:
          'Order {{ number }} is paid and in production, but {{ partner_name }} is suspended, so line {{ line }} ' +
          'is no longer with it. Offer it to another partner, or make it in-house.',
      },
    },
  },
  'order.unpaid_cancelled': {
    audience: { kind: 'customer' },
    channels: ['email', 'feed'],
    subjectType: 'order',
    variables: {
      number: { sample: '1001' },
    },
    defaults: {
      en: {
        subject: 'Order {{ number }} is cancelled',
        body: 'Order {{ number }} was not paid in time, so we have cancelled it. You are welcome to order again.',
      },
    },
  },
  // Chat (chat spec, notifications). The subject is the recipient, who is told; `conversation_id` and `message_id`
  // are kept for the feed's `chat` field and are not in the default text. For a partner, the label and the excerpt
  // never name an order.
  'chat.mentioned': {
    audience: { kind: 'user' },
    channels: ['email', 'feed'],
    subjectType: 'user',
    variables: {
      author_name: { sample: 'Ada Lovelace' },
      conversation_label: { sample: 'Order 1001' },
      excerpt: { sample: 'Can you check the polish on the second part?' },
      link: { sample: 'https://acme.example/chat/01900000-0000-7000-8000-000000000001', url: true, required: true },
      conversation_id: { sample: '01900000-0000-7000-8000-000000000001' },
      message_id: { sample: '01900000-0000-7000-8000-000000000002' },
      // The thread the message is a reply in; empty for a message of the main timeline.
      thread_root_id: { sample: '01900000-0000-7000-8000-000000000003' },
      // The workshop a partner person reads the conversation as; empty for staff and customers.
      partner_id: { sample: '01900000-0000-7000-8000-000000000004' },
    },
    defaults: {
      en: {
        subject: '{{ author_name }} mentioned you in {{ conversation_label }}',
        body: '{{ author_name }} mentioned you in {{ conversation_label }}:\n\n{{ excerpt }}\n\nOpen the conversation: {{ link }}',
      },
    },
  },
  // A customer or partner wrote in an order conversation and no staff member follows it.
  'chat.unanswered': {
    audience: { kind: 'user' },
    channels: ['email', 'feed'],
    subjectType: 'user',
    variables: {
      author_name: { sample: 'Luna Jewels' },
      conversation_label: { sample: 'Order 1001' },
      excerpt: { sample: 'Could you ship this a day earlier?' },
      link: { sample: 'https://acme.example/chat/01900000-0000-7000-8000-000000000001', url: true, required: true },
      conversation_id: { sample: '01900000-0000-7000-8000-000000000001' },
      message_id: { sample: '01900000-0000-7000-8000-000000000002' },
      // The thread the message is a reply in; empty for a message of the main timeline.
      thread_root_id: { sample: '01900000-0000-7000-8000-000000000003' },
      // The workshop a partner person reads the conversation as; empty for staff and customers.
      partner_id: { sample: '01900000-0000-7000-8000-000000000004' },
    },
    defaults: {
      en: {
        subject: 'New message from {{ author_name }} in {{ conversation_label }}',
        body: '{{ author_name }} wrote in {{ conversation_label }} and nobody is following it yet:\n\n{{ excerpt }}\n\nOpen the conversation: {{ link }}',
      },
    },
  },
  // A direct message, or a thread reply, still unread ten minutes later by someone who is not online.
  'chat.unread_message': {
    audience: { kind: 'user' },
    channels: ['email'],
    subjectType: 'user',
    variables: {
      author_name: { sample: 'Ada Lovelace' },
      conversation_label: { sample: 'Ada Lovelace' },
      excerpt: { sample: 'Are you free for a quick call?' },
      link: { sample: 'https://acme.example/chat/01900000-0000-7000-8000-000000000001', url: true, required: true },
      conversation_id: { sample: '01900000-0000-7000-8000-000000000001' },
      message_id: { sample: '01900000-0000-7000-8000-000000000002' },
      // The thread the message is a reply in; empty for a message of the main timeline.
      thread_root_id: { sample: '01900000-0000-7000-8000-000000000003' },
      // The workshop a partner person reads the conversation as; empty for staff and customers.
      partner_id: { sample: '01900000-0000-7000-8000-000000000004' },
    },
    defaults: {
      en: {
        subject: 'Unread message from {{ author_name }}',
        body: '{{ author_name }} wrote to you in {{ conversation_label }}:\n\n{{ excerpt }}\n\nReply here: {{ link }}',
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

export type EventKey = keyof typeof EVENTS;

export type EventVariables<E extends EventKey> = Record<keyof (typeof EVENTS)[E]['variables'], string>;

export function isEventKey(value: string): value is EventKey {
  return Object.prototype.hasOwnProperty.call(EVENTS, value);
}

/** The variables of an event, without the literal types of the catalogue. */
export function variablesOf(event: EventKey): Record<string, VariableSpec> {
  return EVENTS[event].variables;
}

/** Variables rendered as links in HTML email. */
export function urlVariablesOf(event: EventKey): ReadonlySet<string> {
  return new Set(
    Object.entries(variablesOf(event))
      .filter(([, spec]) => spec.url)
      .map(([name]) => name),
  );
}

/** Each variable's sample value, for the template preview. */
export function samplesOf(event: EventKey): Record<string, string> {
  return Object.fromEntries(Object.entries(variablesOf(event)).map(([name, spec]) => [name, spec.sample]));
}
