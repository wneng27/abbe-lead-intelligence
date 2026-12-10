
CREATE TABLE public.sla_notification_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  opportunity_id UUID NOT NULL
    REFERENCES public.opportunities(id) ON DELETE CASCADE,

  stage TEXT NOT NULL
    CHECK (stage IN ('department', 'review')),

  reminder_threshold TEXT NOT NULL
    CHECK (
      reminder_threshold IN ('8h', '4h', '1h', 'breached')
    ),

  sla_assigned_at TIMESTAMPTZ NOT NULL,
  deadline_at TIMESTAMPTZ NOT NULL,

  recipient_id UUID NOT NULL
    REFERENCES public.users(id) ON DELETE CASCADE,

  notified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT sla_notification_events_unique
    UNIQUE (
      opportunity_id,
      stage,
      sla_assigned_at,
      reminder_threshold
    )
);

-- Enable Row Level Security
ALTER TABLE public.sla_notification_events
ENABLE ROW LEVEL SECURITY;

-- Prevent direct access from regular application roles
REVOKE ALL ON TABLE public.sla_notification_events
FROM anon, authenticated;

-- Index for opportunity and SLA stage lookups
CREATE INDEX idx_sla_notification_events_opportunity
ON public.sla_notification_events (opportunity_id, stage);
