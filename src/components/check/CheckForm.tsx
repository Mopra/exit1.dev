"use client"

import { useCallback, useMemo, useRef, useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useFieldArray, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { cn } from '@/lib/utils';
import * as z from 'zod';
import {
  Button,
  Input,
  CheckIntervalSelector,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Badge,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormDescription,
  FormMessage,
  Textarea,
  Slider,
  Switch,
  Sheet,
  SheetContent,
  SheetTitle,
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '../ui';
import {
  Globe,
  Code,
  Server,
  Radio,
  Activity,
  Plus,
  Zap,
  ArrowRight,
  Check,
  Copy,
  MapPin,
  Clock,
  Info,
  ChevronDown,
  Settings,
  Shield,
  Send,
  Code2,
  Search,
  HeartPulse,
  FileBadge,
  Sparkles,
  Lock,
  X,
} from 'lucide-react';
import { BadgeEmbed } from './BadgeEmbed';
import type { JsonPathOperator, MatchMode, ResponseValidation, Website } from '../../types';
import type { CheckChannels } from '../../../functions/src/check-coverage';
import { NewCheckAlerts } from './NewCheckAlerts';
import { copyToClipboard } from '../../utils/clipboard';
import { toast } from 'sonner';
import { getDefaultExpectedStatusCodesValue, getDefaultHttpMethod } from '../../lib/check-defaults';
import { SEVERITY_LABELS } from '../../lib/severity';
import { LLM_PRESETS, getLlmPreset } from '../../lib/llm-presets';
import { CHECK_INTERVALS, heartbeatAlertText } from '../../lib/check-intervals';
import { usePlan } from '../../hooks/usePlan';
import { useAdmin } from '@/hooks/useAdmin';
import { cheapestDnsTier, getMinCheckIntervalSecondsForTier } from '../../lib/subscription';
import { billingPlansHref } from '../../lib/billing-links';
import { CopyGlyph } from "@/components/ui/CopyGlyph"

// Common IANA timezones grouped by region for the notification timezone selector
const TIMEZONE_OPTIONS = [
  { value: '_utc', label: 'UTC (default)' },
  // Americas
  { value: 'America/New_York', label: 'Eastern Time (US)' },
  { value: 'America/Chicago', label: 'Central Time (US)' },
  { value: 'America/Denver', label: 'Mountain Time (US)' },
  { value: 'America/Los_Angeles', label: 'Pacific Time (US)' },
  { value: 'America/Anchorage', label: 'Alaska' },
  { value: 'Pacific/Honolulu', label: 'Hawaii' },
  { value: 'America/Toronto', label: 'Toronto' },
  { value: 'America/Vancouver', label: 'Vancouver' },
  { value: 'America/Sao_Paulo', label: 'Sao Paulo' },
  { value: 'America/Argentina/Buenos_Aires', label: 'Buenos Aires' },
  { value: 'America/Mexico_City', label: 'Mexico City' },
  // Europe
  { value: 'Europe/London', label: 'London (GMT/BST)' },
  { value: 'Europe/Paris', label: 'Paris (CET)' },
  { value: 'Europe/Berlin', label: 'Berlin (CET)' },
  { value: 'Europe/Amsterdam', label: 'Amsterdam (CET)' },
  { value: 'Europe/Madrid', label: 'Madrid (CET)' },
  { value: 'Europe/Rome', label: 'Rome (CET)' },
  { value: 'Europe/Stockholm', label: 'Stockholm (CET)' },
  { value: 'Europe/Helsinki', label: 'Helsinki (EET)' },
  { value: 'Europe/Moscow', label: 'Moscow (MSK)' },
  { value: 'Europe/Istanbul', label: 'Istanbul (TRT)' },
  // Asia
  { value: 'Asia/Dubai', label: 'Dubai (GST)' },
  { value: 'Asia/Kolkata', label: 'India (IST)' },
  { value: 'Asia/Bangkok', label: 'Bangkok (ICT)' },
  { value: 'Asia/Singapore', label: 'Singapore (SGT)' },
  { value: 'Asia/Hong_Kong', label: 'Hong Kong (HKT)' },
  { value: 'Asia/Shanghai', label: 'Shanghai (CST)' },
  { value: 'Asia/Tokyo', label: 'Tokyo (JST)' },
  { value: 'Asia/Seoul', label: 'Seoul (KST)' },
  // Oceania
  { value: 'Australia/Sydney', label: 'Sydney (AEST)' },
  { value: 'Australia/Melbourne', label: 'Melbourne (AEST)' },
  { value: 'Australia/Perth', label: 'Perth (AWST)' },
  { value: 'Pacific/Auckland', label: 'Auckland (NZST)' },
  // Africa
  { value: 'Africa/Johannesburg', label: 'Johannesburg (SAST)' },
  { value: 'Africa/Cairo', label: 'Cairo (EET)' },
  { value: 'Africa/Lagos', label: 'Lagos (WAT)' },
];

const JSON_PATH_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'exists',
  'greater_than',
  'greater_or_equal',
  'less_than',
  'less_or_equal',
] as const satisfies readonly JsonPathOperator[];

const JSON_PATH_OPERATOR_LABELS: Record<JsonPathOperator, string> = {
  equals: 'equals',
  not_equals: 'not equals',
  contains: 'contains',
  exists: 'exists',
  greater_than: '>',
  greater_or_equal: '>=',
  less_than: '<',
  less_or_equal: '<=',
};

const NUMERIC_JSON_PATH_OPERATORS: ReadonlySet<JsonPathOperator> = new Set([
  'greater_than', 'greater_or_equal', 'less_than', 'less_or_equal',
]);

const isNumericText = (v: string) => v.trim() !== '' && Number.isFinite(Number(v.trim()));

const EMPTY_JSON_ASSERTION = { path: '', operator: 'equals' as JsonPathOperator, expectedValue: '' };

const formSchema = z.object({
  name: z.string().min(1, 'Display name is required'),
  url: z.string(),
  type: z.enum(['website', 'rest_endpoint', 'llm', 'tcp', 'udp', 'ping', 'websocket', 'redirect', 'dns', 'heartbeat', 'domain']),
  // Seconds. The steps come from CHECK_INTERVALS; the API can set values in between.
  checkFrequency: z.number().min(15),
  httpMethod: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional(),
  expectedStatusCodes: z.string().optional(),
  requestHeaders: z.string().optional(),
  requestBody: z.string().optional(),
  containsText: z.string().optional(),
  containsTextMode: z.enum(['all', 'any']).optional(),
  notContainsText: z.string().optional(),
  jsonAssertions: z.array(z.object({
    path: z.string(),
    operator: z.enum(JSON_PATH_OPERATORS),
    expectedValue: z.string(),
  }).superRefine((a, ctx) => {
    if (a.path.trim() && NUMERIC_JSON_PATH_OPERATORS.has(a.operator) && !isNumericText(a.expectedValue)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['expectedValue'], message: 'Enter a number' });
    }
  })).max(20).optional(),
  jsonAssertionsMode: z.enum(['all', 'any']).optional(),
  immediateRecheckEnabled: z.boolean().optional(),
  downConfirmationAttempts: z.union([z.number().min(1).max(99), z.literal('')]).optional(),
  peerConfirmDisabled: z.boolean().optional(),
  responseTimeLimit: z.union([z.number().min(1).max(30000), z.literal(''), z.undefined()]).optional(),
  cacheControlNoCache: z.boolean().optional(),
  ignoreSslErrors: z.boolean().optional(),
  redirectExpectedTarget: z.string().optional(),
  redirectMatchMode: z.enum(['contains', 'exact']).optional(),
  maxRedirects: z.union([z.number().min(0).max(10), z.literal('')]).optional(),
  pingPackets: z.union([z.number().min(1).max(5), z.literal('')]).optional(),
  checkRegionOverride: z.enum(['vps-eu-1', 'vps-us-1']).optional(),
  timezone: z.string().optional(),
  // P1 (critical) … P5 (minimal) — drives integration alert priority and hard-caps
  // every alert the check sends. Only submitted when useDefaultPriority is off.
  severity: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional(),
  // On (default) = no explicit severity stored; integrations use their own priority.
  useDefaultPriority: z.boolean().optional(),
  dnsRecordTypes: z.array(z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA'])).optional(),
  // Admin-only: surface this check as a public uptime landing page (exit1.dev/status).
  public: z.boolean().optional(),
  publicSlug: z.string().optional(),
});

type CheckFormData = z.infer<typeof formSchema>;
type FormJsonAssertion = NonNullable<CheckFormData['jsonAssertions']>[number];

const expectedValueToText = (v: unknown): string =>
  v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);

// Stored validation -> form rows. The list wins over the legacy single assertion,
// matching the runner. Always at least one (empty) row so the editor is visible.
function toFormJsonAssertions(rv: ResponseValidation | undefined): FormJsonAssertion[] {
  const stored = rv?.jsonAssertions?.length
    ? rv.jsonAssertions
    : rv?.jsonPath
      ? [{ path: rv.jsonPath, operator: rv.jsonPathOperator, expectedValue: rv.expectedValue }]
      : [];
  const rows = stored.map((a) => ({
    path: a.path,
    operator: a.operator ?? 'equals',
    expectedValue: expectedValueToText(a.expectedValue),
  }));
  return rows.length ? rows : [EMPTY_JSON_ASSERTION];
}

const splitCommaList = (v: string | undefined): string[] =>
  (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

// Form -> stored validation. One assertion is written to the legacy single fields,
// so checks that never use AND/OR keep the shape every runner already understands;
// two or more go to jsonAssertions.
function toResponseValidation(data: CheckFormData): ResponseValidation {
  const validation: ResponseValidation = {};
  const containsText = splitCommaList(data.containsText);
  if (containsText.length) {
    validation.containsText = containsText;
    if (data.containsTextMode === 'any' && containsText.length > 1) validation.containsTextMode = 'any';
  }
  const notContainsText = splitCommaList(data.notContainsText);
  if (notContainsText.length) validation.notContainsText = notContainsText;

  const assertions = (data.jsonAssertions ?? [])
    .filter((a) => a.path.trim())
    .map((a) => {
      const out: { path: string; operator: JsonPathOperator; expectedValue?: unknown } = {
        path: a.path.trim(),
        operator: a.operator,
      };
      // 'exists' ignores expectedValue; numeric operators store a real number.
      if (a.operator !== 'exists') {
        out.expectedValue = NUMERIC_JSON_PATH_OPERATORS.has(a.operator) ? Number(a.expectedValue.trim()) : a.expectedValue;
      }
      return out;
    });
  if (assertions.length === 1) {
    const [only] = assertions;
    validation.jsonPath = only.path;
    validation.jsonPathOperator = only.operator;
    if ('expectedValue' in only) validation.expectedValue = only.expectedValue;
  } else if (assertions.length > 1) {
    validation.jsonAssertions = assertions;
    validation.jsonAssertionsMode = (data.jsonAssertionsMode ?? 'all') as MatchMode;
  }
  return validation;
}

type UrlProtocol = 'https://' | 'http://' | 'tcp://' | 'udp://' | 'ping://' | 'ws://' | 'wss://';

const DEFAULT_URL_PROTOCOL: UrlProtocol = 'https://';

const normalizeProtocol = (raw?: string | null): UrlProtocol | null => {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'http://') return 'http://';
  if (lower === 'https://') return 'https://';
  if (lower === 'tcp://') return 'tcp://';
  if (lower === 'udp://') return 'udp://';
  if (lower === 'ping://') return 'ping://';
  if (lower === 'ws://') return 'ws://';
  if (lower === 'wss://') return 'wss://';
  return null;
};

const splitUrlProtocol = (
  value?: string | null,
  fallbackProtocol: UrlProtocol = DEFAULT_URL_PROTOCOL
): { protocol: UrlProtocol; rest: string } => {
  const raw = (value ?? '').trim();
  if (!raw) {
    return { protocol: fallbackProtocol, rest: '' };
  }
  const match = raw.match(/^(https?:\/\/|tcp:\/\/|udp:\/\/|ping:\/\/|wss?:\/\/)(.*)$/i);
  if (!match) {
    return { protocol: fallbackProtocol, rest: raw };
  }
  const protocol = normalizeProtocol(match[1]) ?? fallbackProtocol;
  return { protocol, rest: match[2] };
};

const buildFullUrl = (value: string, protocol: UrlProtocol): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  if (/^(https?:\/\/|tcp:\/\/|udp:\/\/|ping:\/\/|wss?:\/\/)/i.test(trimmed)) {
    return trimmed;
  }
  return `${protocol}${trimmed}`;
};

const parseSocketTarget = (value: string): { hostname: string; port: number } | null => {
  try {
    const urlObj = new URL(value);
    if (!urlObj.hostname || !urlObj.port) return null;
    const port = Number(urlObj.port);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
    return { hostname: urlObj.hostname, port };
  } catch {
    return null;
  }
};

/**
 * Parses a status codes string that can contain individual codes and ranges.
 * Examples: "200", "200, 201, 204", "200-299", "200-299, 301-308, 400"
 */
const parseStatusCodes = (input: string): number[] => {
  const codes: number[] = [];
  const parts = input.split(',').map(s => s.trim()).filter(s => s);

  for (const part of parts) {
    // Check if it's a range (e.g., "200-299")
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      if (!isNaN(start) && !isNaN(end) && start <= end && start >= 100 && end <= 599) {
        for (let i = start; i <= end; i++) {
          if (!codes.includes(i)) {
            codes.push(i);
          }
        }
      }
    } else {
      // Single code
      const code = parseInt(part, 10);
      if (!isNaN(code) && code >= 100 && code <= 599 && !codes.includes(code)) {
        codes.push(code);
      }
    }
  }

  return codes.sort((a, b) => a - b);
};

const CHECK_TYPES = [
  { value: 'website', label: 'Web', icon: Globe },
  { value: 'rest_endpoint', label: 'API', icon: Code },
  { value: 'llm', label: 'LLM', icon: Sparkles },
  { value: 'redirect', label: 'Redirect', icon: ArrowRight },
  { value: 'tcp', label: 'TCP', icon: Server },
  { value: 'udp', label: 'UDP', icon: Radio },
  { value: 'ping', label: 'Ping', icon: Activity },
  { value: 'websocket', label: 'WS', icon: Zap },
  { value: 'dns', label: 'DNS', icon: Search },
  { value: 'heartbeat', label: 'Beat', icon: HeartPulse },
  { value: 'domain', label: 'Domain', icon: FileBadge },
] as const;

interface CheckFormProps {
  mode?: 'create' | 'edit';
  initialCheck?: Website | null;
  duplicateFrom?: Website | null;
  onSubmit: (data: {
    id?: string;
    name: string;
    url: string;
    type: 'website' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain';
    checkFrequency?: number;
    httpMethod?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
    expectedStatusCodes?: number[];
    requestHeaders?: { [key: string]: string };
    requestBody?: string;
    responseValidation?: ResponseValidation;
    redirectValidation?: {
      expectedTarget: string;
      matchMode: 'contains' | 'exact';
    } | null;
    maxRedirects?: number | null;
    immediateRecheckEnabled?: boolean;
    downConfirmationAttempts?: number;
    peerConfirmDisabled?: boolean;
    cacheControlNoCache?: boolean;
    ignoreSslErrors?: boolean;
    checkRegionOverride?: 'vps-eu-1' | 'vps-us-1' | null;
    timezone?: string | null;
    dnsRecordTypes?: string[];
    severity?: 1 | 2 | 3 | 4 | 5 | null;
    public?: boolean;
    publicSlug?: string | null;
    /** Create only: the user ticked "Email me when it goes down". */
    emailAlerts?: boolean;
  }) => Promise<void>;
  loading?: boolean;
  isOpen: boolean;
  onClose: () => void;
  prefillWebsiteUrl?: string | null;
  /** Will a check created now alert anyone? Left out until that is known. */
  newCheckAlerts?: {
    channels: CheckChannels;
    emailTo: string;
    bouncedTo: string;
    canTurnOn: boolean;
  };
}

export default function CheckForm({
  mode = 'create',
  initialCheck = null,
  duplicateFrom = null,
  onSubmit,
  loading = false,
  isOpen,
  onClose,
  prefillWebsiteUrl,
  newCheckAlerts
}: CheckFormProps) {
  const [emailMe, setEmailMe] = useState(false);
  const [copiedCheckId, setCopiedCheckId] = useState(false);
  const [copiedHeartbeatUrl, setCopiedHeartbeatUrl] = useState(false);
  const [urlProtocol, setUrlProtocol] = useState<UrlProtocol>(DEFAULT_URL_PROTOCOL);
  const [settingsOpen, setSettingsOpen] = useState(mode === 'edit');
  const [httpConfigOpen, setHttpConfigOpen] = useState(false);
  const [embedOpen, setEmbedOpen] = useState(false);
  // Track whether the user has manually edited the name field
  // so we don't overwrite custom names when the URL changes
  const userEditedName = useRef(false);

  // Get user's subscription tier for check interval limits
  const { tier, limits, paid, regionChoice, isLoading: planLoading } = usePlan();
  const { isAdmin } = useAdmin();
  const minCheckIntervalSeconds = getMinCheckIntervalSecondsForTier(tier);
  // New DNS checks need a plan with DNS monitoring, and DNS has its own, slower
  // interval floor. A check that already is DNS stays editable on every plan.
  const dnsMinSeconds = limits.minDnsIntervalSeconds;
  const dnsFormFloor = Math.max(minCheckIntervalSeconds, dnsMinSeconds ?? 0);
  const editingDnsCheck = mode === 'edit' && initialCheck?.type === 'dns';
  const dnsLocked = !planLoading && dnsMinSeconds === null && !editingDnsCheck;
  const dnsUpgrade = cheapestDnsTier();
  const [dnsHintOpen, setDnsHintOpen] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // Region pinning is Nano and up (TIER_LIMITS.regionChoice). Everyone else is
  // locked to vps-eu-1 — this used to read `pro`, which hid the picker from the
  // Nano users the entitlement moved down to.
  const canPickRegion = regionChoice;

  const form = useForm<CheckFormData>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      name: '',
      url: prefillWebsiteUrl ? splitUrlProtocol(prefillWebsiteUrl).rest : '',
      type: 'website',
      checkFrequency: 300, // Default to 5 minutes (seconds)
      httpMethod: getDefaultHttpMethod('website'),
      expectedStatusCodes: getDefaultExpectedStatusCodesValue('website'),
      requestHeaders: '',
      requestBody: '',
      containsText: '',
      containsTextMode: 'all',
      notContainsText: '',
      jsonAssertions: [EMPTY_JSON_ASSERTION],
      jsonAssertionsMode: 'all',
      immediateRecheckEnabled: true, // Default to enabled
      downConfirmationAttempts: 4, // Default to 4 (matching CONFIG.DOWN_CONFIRMATION_ATTEMPTS)
      peerConfirmDisabled: false, // Default off — peer confirmation ON for eligible checks

      responseTimeLimit: '', // Empty = disabled
      cacheControlNoCache: false,
      ignoreSslErrors: false,
      maxRedirects: 0,
      checkRegionOverride: 'vps-eu-1',
      timezone: '_utc',
      severity: 3, // Slider position once "use default priority" is switched off.
      useDefaultPriority: true, // New checks follow the integration's own priority.
      dnsRecordTypes: ['A'],
      public: false,
      publicSlug: '',
    },
  });

  const watchHttpMethod = form.watch('httpMethod');
  const watchType = form.watch('type');
  const watchPublic = form.watch('public');
  const jsonAssertionFields = useFieldArray({ control: form.control, name: 'jsonAssertions' });
  const watchJsonAssertions = form.watch('jsonAssertions');
  const isLlmType = watchType === 'llm';
  const isHttpType = watchType === 'website' || watchType === 'rest_endpoint' || watchType === 'llm' || watchType === 'redirect';
  const isSocketType = watchType === 'tcp' || watchType === 'udp';
  const isPingType = watchType === 'ping';
  const isWebSocketType = watchType === 'websocket';
  const isRedirectType = watchType === 'redirect';
  const isDnsType = watchType === 'dns';
  const isHeartbeatType = watchType === 'heartbeat';
  const isDomainType = watchType === 'domain';

  const effectiveCheck = useMemo(() => {
    if (mode !== 'edit') return null;
    return initialCheck;
  }, [mode, initialCheck]);
  const heartbeatPingUrl = effectiveCheck?.heartbeatToken
    ? `https://vps.exit1.dev/heartbeat/${effectiveCheck.heartbeatToken}`
    : null;

  // Ensure form closes when isOpen becomes false
  useEffect(() => {
    if (!isOpen) {
      setEmailMe(false);
      form.reset();
      setCopiedCheckId(false);
      setCopiedHeartbeatUrl(false);
      setUrlProtocol(DEFAULT_URL_PROTOCOL);
      setSettingsOpen(false);
      setHttpConfigOpen(false);
      setDnsHintOpen(false);
      setRefusal(null);
    }
  }, [isOpen, form]);

  // Open settings by default in edit mode
  useEffect(() => {
    if (isOpen && mode === 'edit') {
      setSettingsOpen(true);
    }
  }, [isOpen, mode]);

  useEffect(() => {
    // Reset copied state when edit target changes
    setCopiedCheckId(false);
    setCopiedHeartbeatUrl(false);
  }, [effectiveCheck?.id]);

  // Shared helper: convert a Website into form-ready values
  const prefillFromCheck = useCallback((source: Website, nameOverride?: string) => {
    const type: 'website' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain' =
      source.type === 'rest_endpoint'
        ? 'rest_endpoint'
        : source.type === 'llm'
          ? 'llm'
        : source.type === 'tcp'
          ? 'tcp'
          : source.type === 'udp'
            ? 'udp'
            : source.type === 'ping'
              ? 'ping'
              : source.type === 'websocket'
                ? 'websocket'
                : source.type === 'redirect'
                  ? 'redirect'
                  : source.type === 'dns'
                    ? 'dns'
                    : source.type === 'heartbeat'
                      ? 'heartbeat'
                      : source.type === 'domain'
                        ? 'domain'
                        : 'website';

    const fallbackProtocol: UrlProtocol =
      type === 'tcp' ? 'tcp://' : type === 'udp' ? 'udp://' : type === 'ping' ? 'ping://' : type === 'websocket' ? 'wss://' : type === 'dns' ? DEFAULT_URL_PROTOCOL : DEFAULT_URL_PROTOCOL;
    // Domain-only checks store a synthetic `domain://example.com` URL — display
    // the bare domain in the input instead.
    const { protocol, rest } = type === 'domain'
      ? { protocol: DEFAULT_URL_PROTOCOL, rest: source.domainExpiry?.domain ?? source.url.replace(/^domain:\/\//, '') }
      : splitUrlProtocol(source.url, fallbackProtocol);
    const cleanUrl = rest;
    const seconds = Math.round((source.checkFrequency ?? 60) * 60); // stored as minutes (can be fractional)
    // Ensure the interval is valid and respects the user's tier minimum
    // The check's own interval counts too: one set through the API must survive an edit here.
    const validIntervals: number[] = [...CHECK_INTERVALS.map((i) => i.value), seconds];
    const isValidInterval = validIntervals.includes(seconds);
    // Clamp to tier minimum if needed (e.g., if check was created on nano but user is now on free)
    // An existing DNS check keeps the interval it runs at: saving another field must not change it.
    const floorSeconds = type !== 'dns' ? minCheckIntervalSeconds : mode === 'edit' ? 0 : dnsFormFloor;
    const clampedSeconds = Math.max(seconds, floorSeconds);
    const safeSeconds = isValidInterval && clampedSeconds === seconds ? seconds :
                        validIntervals.includes(clampedSeconds) ? clampedSeconds : 3600;

    const isHttpCheckType = type === 'website' || type === 'rest_endpoint' || type === 'llm' || type === 'redirect';
    const expectedStatusCodes =
      isHttpCheckType && source.expectedStatusCodes?.length
        ? source.expectedStatusCodes.join(',')
        : isHttpCheckType
          ? getDefaultExpectedStatusCodesValue(type)
          : '';

    const requestHeaders =
      source.requestHeaders
        ? Object.entries(source.requestHeaders)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n')
        : '';

    const containsText = source.responseValidation?.containsText?.length
      ? source.responseValidation.containsText.join(',')
      : '';
    const notContainsText = source.responseValidation?.notContainsText?.length
      ? source.responseValidation.notContainsText.join(',')
      : '';
    const jsonAssertions = toFormJsonAssertions(source.responseValidation);
    setUrlProtocol(protocol);

    form.reset({
      name: nameOverride ?? (source.name ?? ''),
      url: cleanUrl,
      type,
      checkFrequency: safeSeconds as CheckFormData['checkFrequency'],
      httpMethod: isHttpCheckType
        ? (source.httpMethod as CheckFormData['httpMethod']) ?? getDefaultHttpMethod(type)
        : undefined,
      expectedStatusCodes,
      requestHeaders,
      requestBody: source.requestBody ?? '',
      containsText,
      containsTextMode: source.responseValidation?.containsTextMode ?? 'all',
      notContainsText,
      jsonAssertions,
      jsonAssertionsMode: source.responseValidation?.jsonAssertionsMode ?? 'all',
      immediateRecheckEnabled: source.immediateRecheckEnabled !== false,
      downConfirmationAttempts: source.downConfirmationAttempts ?? 4,
      peerConfirmDisabled: (source as { peerConfirmDisabled?: boolean }).peerConfirmDisabled === true,
      responseTimeLimit: source.responseTimeLimit || '',
      cacheControlNoCache: source.cacheControlNoCache === true,
      ignoreSslErrors: source.ignoreSslErrors === true,
      redirectExpectedTarget: source.redirectValidation?.expectedTarget ?? '',
      redirectMatchMode: source.redirectValidation?.matchMode ?? 'contains',
      maxRedirects: source.maxRedirects ?? 0,
      pingPackets: source.pingPackets ?? 3,
      // Map stored value to one of the live VPS regions. Legacy GCF region
      // values (us-central1, europe-west1, asia-southeast1) are dormant and
      // route to Frankfurt anyway, so collapse them to vps-eu-1 for display.
      checkRegionOverride: source.checkRegionOverride === 'vps-us-1' ? 'vps-us-1' : 'vps-eu-1',
      timezone: source.timezone || '_utc',
      severity: source.severity ?? 3,
      useDefaultPriority: source.severity == null,
      dnsRecordTypes: source.dnsMonitoring?.recordTypes ?? ['A'],
      public: source.public === true,
      publicSlug: source.publicSlug ?? '',
    });

    userEditedName.current = true;
  }, [form, minCheckIntervalSeconds, dnsFormFloor, mode]);

  // Prefill the form when editing an existing check
  useEffect(() => {
    if (!isOpen) return;
    if (mode !== 'edit') return;
    if (!effectiveCheck) return;
    prefillFromCheck(effectiveCheck);
  }, [isOpen, mode, effectiveCheck, prefillFromCheck]);

  // Prefill form when duplicating an existing check (opens in create mode)
  useEffect(() => {
    if (!isOpen) return;
    if (mode !== 'create') return;
    if (!duplicateFrom) return;
    prefillFromCheck(duplicateFrom, `${duplicateFrom.name ?? ''} (copy)`);
  }, [isOpen, mode, duplicateFrom, prefillFromCheck]);

  // Reset userEditedName when form opens in create mode (but not when duplicating)
  useEffect(() => {
    if (isOpen && mode === 'create' && !duplicateFrom) {
      userEditedName.current = false;
    }
  }, [isOpen, mode, duplicateFrom]);

  // Handle prefill website URL when form opens (skip if duplicating)
  useEffect(() => {
    if (mode !== 'create') return;
    if (duplicateFrom) return;
    if (isOpen && prefillWebsiteUrl) {
      const { protocol, rest } = splitUrlProtocol(prefillWebsiteUrl);
      const cleanUrl = rest;
      setUrlProtocol(protocol);
      form.setValue('url', cleanUrl);

      // Auto-generate name from the pre-filled URL
      try {
        const fullUrl = buildFullUrl(cleanUrl, protocol);
        const url = new URL(fullUrl);
        const hostname = url.hostname;

        if (hostname && hostname.length > 0) {
          let friendlyName = hostname
            .replace(/^www\./, '')
            .split('.')
            .slice(0, -1)
            .join('.')
            .replace(/[-_.]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .split(' ')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
            .join(' ');

          if (!friendlyName || friendlyName.length < 2) {
            const domainWithoutExtension = hostname
              .replace(/^www\./, '')
              .split('.')
              .slice(0, -1)
              .join('.');
            friendlyName = domainWithoutExtension || hostname.replace(/^www\./, '');
          }

          form.setValue('name', friendlyName);
        }
      } catch (error) {
        console.error('Error generating name from URL:', error);
        form.setValue('name', cleanUrl);
      }
    }
  }, [isOpen, prefillWebsiteUrl, form]);

  // Auto-generate name from URL when URL changes
  const handleUrlChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawUrl = e.target.value;
    const protocolMatch = rawUrl.match(/^(https?:\/\/|tcp:\/\/|udp:\/\/|ping:\/\/|wss?:\/\/)(.*)$/i);
    const candidateProtocol = protocolMatch ? normalizeProtocol(protocolMatch[1]) : null;
    const isAllowedProtocol = Boolean(candidateProtocol) && (
      isHttpType
        ? candidateProtocol === 'http://' || candidateProtocol === 'https://'
        : isPingType
          ? candidateProtocol === 'ping://'
          : isWebSocketType
            ? candidateProtocol === 'ws://' || candidateProtocol === 'wss://'
            : candidateProtocol === 'tcp://' || candidateProtocol === 'udp://'
    );
    const nextProtocol = isAllowedProtocol && candidateProtocol ? candidateProtocol : urlProtocol;
    const nextUrl = protocolMatch ? (isAllowedProtocol ? protocolMatch[2] : rawUrl) : rawUrl;

    if (nextProtocol !== urlProtocol) {
      setUrlProtocol(nextProtocol);
    }

    form.setValue('url', nextUrl);

    // Don't overwrite the name if the user has manually edited it
    if (userEditedName.current) return;

    if (!nextUrl.trim()) {
      form.setValue('name', '');
      return;
    }

    try {
      if (nextUrl.length > 0) {
        const fullUrl = buildFullUrl(nextUrl, nextProtocol);
        if (isDnsType) {
          const dnsDomain = nextUrl.trim();
          if (dnsDomain) {
            form.setValue('name', `DNS ${dnsDomain}`);
          }
          return;
        }
        if (isDomainType) {
          const domain = nextUrl.trim();
          if (domain) {
            form.setValue('name', domain);
          }
          return;
        }
        if (isPingType) {
          const pingHost = nextUrl.trim();
          if (pingHost) {
            form.setValue('name', `Ping ${pingHost}`);
          }
          return;
        }
        if (isWebSocketType) {
          try {
            const wsUrl = new URL(fullUrl);
            if (wsUrl.hostname) {
              form.setValue('name', `WS ${wsUrl.hostname}${wsUrl.port ? ':' + wsUrl.port : ''}`);
            }
          } catch { /* ignore */ }
          return;
        }
        if (isSocketType) {
          const target = parseSocketTarget(fullUrl);
          if (target) {
            form.setValue('name', `${target.hostname}:${target.port}`);
          }
          return;
        }
        const url = new URL(fullUrl);
        const hostname = url.hostname;

        if (hostname && hostname.length > 0) {
          let friendlyName = hostname
            .replace(/^www\./, '')
            .split('.')
            .slice(0, -1)
            .join('.')
            .replace(/[-_.]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .split(' ')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
            .join(' ');

          if (!friendlyName || friendlyName.length < 2) {
            const domainWithoutExtension = hostname
              .replace(/^www\./, '')
              .split('.')
              .slice(0, -1)
              .join('.');
            friendlyName = domainWithoutExtension || hostname.replace(/^www\./, '');
          }

          form.setValue('name', friendlyName);
        }
      } else {
        form.setValue('name', '');
      }
    } catch {
      form.setValue('name', '');
    }
  };

  // Reset HTTP method and status codes when type changes
  const handleTypeChange = (newType: 'website' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain') => {
    if (newType === 'dns' && dnsLocked) {
      // Not applied: the hint under the types says which plan has it.
      setDnsHintOpen(true);
      return;
    }
    setDnsHintOpen(false);
    setRefusal(null);
    form.setValue('type', newType);
    if (newType === 'llm') {
      // LLM checks are HTTPS POSTs; default to a 200-only success and POST method.
      if (urlProtocol === 'tcp://' || urlProtocol === 'udp://' || urlProtocol === 'ping://' || urlProtocol === 'ws://' || urlProtocol === 'wss://') {
        setUrlProtocol(DEFAULT_URL_PROTOCOL);
      }
      form.setValue('httpMethod', 'POST');
      form.setValue('expectedStatusCodes', getDefaultExpectedStatusCodesValue('llm'));
    } else if (newType === 'tcp' || newType === 'udp') {
      const protocol = newType === 'tcp' ? 'tcp://' : 'udp://';
      setUrlProtocol(protocol);
      form.setValue('httpMethod', undefined);
      form.setValue('expectedStatusCodes', '');
    } else if (newType === 'ping') {
      setUrlProtocol('ping://');
      form.setValue('httpMethod', undefined);
      form.setValue('expectedStatusCodes', '');
    } else if (newType === 'websocket') {
      setUrlProtocol('wss://');
      form.setValue('httpMethod', undefined);
      form.setValue('expectedStatusCodes', '');
    } else if (newType === 'dns') {
      // DNS checks use bare domains — no protocol prefix
      setUrlProtocol(DEFAULT_URL_PROTOCOL); // Not actually used for DNS
      form.setValue('httpMethod', undefined);
      form.setValue('expectedStatusCodes', '');
      form.setValue('dnsRecordTypes', effectiveCheck?.dnsMonitoring?.recordTypes ?? ['A']);
      if (form.getValues('checkFrequency') < dnsFormFloor) {
        form.setValue('checkFrequency', dnsFormFloor as CheckFormData['checkFrequency']);
      }
    } else if (newType === 'heartbeat') {
      form.setValue('httpMethod', undefined);
      form.setValue('expectedStatusCodes', '');
      form.setValue('url', '');
    } else if (newType === 'domain') {
      // Domain-only checks use a bare domain — no protocol prefix
      setUrlProtocol(DEFAULT_URL_PROTOCOL);
      form.setValue('httpMethod', undefined);
      form.setValue('expectedStatusCodes', '');
    } else {
      if (urlProtocol === 'tcp://' || urlProtocol === 'udp://' || urlProtocol === 'ping://' || urlProtocol === 'ws://' || urlProtocol === 'wss://') {
        setUrlProtocol(DEFAULT_URL_PROTOCOL);
      }
      form.setValue('httpMethod', getDefaultHttpMethod(newType));
      form.setValue('expectedStatusCodes', getDefaultExpectedStatusCodesValue(newType));
    }
  };

  // Apply a provider preset for the LLM check type: fills URL, auth header,
  // canary body, and a default model/content assertion (all editable after).
  const applyLlmPreset = (presetId: string) => {
    const preset = getLlmPreset(presetId);
    if (!preset) return;
    setUrlProtocol('https://');
    form.setValue('url', preset.url);
    form.setValue('httpMethod', preset.httpMethod);
    form.setValue('expectedStatusCodes', preset.expectedStatusCodes);
    form.setValue('requestHeaders', preset.requestHeaders);
    form.setValue('requestBody', preset.requestBody);
    form.setValue('containsText', preset.containsText);
    form.setValue('jsonAssertions', [
      { path: preset.jsonPath, operator: preset.jsonPathOperator, expectedValue: preset.expectedValue },
    ]);
    if (!form.getValues('name')?.trim()) {
      form.setValue('name', `${preset.label} LLM`);
      userEditedName.current = true;
    }
    // Reveal headers/body/validation so the user spots the YOUR_API_KEY placeholder.
    setHttpConfigOpen(true);
  };

  const onFormSubmit = async (data: CheckFormData) => {
    const isHttpCheck = data.type === 'website' || data.type === 'rest_endpoint' || data.type === 'llm' || data.type === 'redirect';
    const isSocketCheck = data.type === 'tcp' || data.type === 'udp';
    const isPingCheck = data.type === 'ping';
    const isWebSocketCheck = data.type === 'websocket';
    const isHeartbeatCheck = data.type === 'heartbeat';
    const isDomainCheck = data.type === 'domain';
    const protocolOverride: UrlProtocol | null =
      data.type === 'tcp' ? 'tcp://' : data.type === 'udp' ? 'udp://' : data.type === 'ping' ? 'ping://' : data.type === 'websocket' ? urlProtocol : null;
    const isDnsCheck = data.type === 'dns';

    // URL is required for all types except heartbeat
    if (!isHeartbeatCheck && !data.url.trim()) {
      form.setError('url', { type: 'manual', message: 'URL is required' });
      return;
    }

    const fullUrl = isHeartbeatCheck ? '' : (isDnsCheck || isDomainCheck) ? data.url.trim() : buildFullUrl(data.url, protocolOverride ?? urlProtocol);

    if (isSocketCheck) {
      const parsed = parseSocketTarget(fullUrl);
      if (!parsed) {
        form.setError('url', {
          type: 'manual',
          message: 'Enter a valid host and port, e.g. example.com:443'
        });
        return;
      }
    }

    if (isPingCheck) {
      const pingHost = data.url.trim();
      if (!pingHost || !/^[a-zA-Z0-9]([a-zA-Z0-9\-\.]*[a-zA-Z0-9])?$/.test(pingHost)) {
        form.setError('url', {
          type: 'manual',
          message: 'Enter a valid hostname or IP address, e.g. example.com or 1.2.3.4'
        });
        return;
      }
    }

    if (isWebSocketCheck) {
      try {
        const wsUrl = new URL(fullUrl);
        if (!wsUrl.hostname) {
          form.setError('url', {
            type: 'manual',
            message: 'Enter a valid WebSocket URL, e.g. example.com/ws'
          });
          return;
        }
      } catch {
        form.setError('url', {
          type: 'manual',
          message: 'Enter a valid WebSocket URL, e.g. example.com/ws'
        });
        return;
      }
    }

    if (isDnsCheck) {
      const domain = data.url.trim();
      if (!domain || !/^[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/.test(domain)) {
        form.setError('url', {
          type: 'manual',
          message: 'Enter a valid domain like example.com (no protocol)'
        });
        return;
      }
    }

    if (isDomainCheck) {
      const domain = data.url.trim();
      // Same shape as DNS — bare domain, no protocol. The backend re-validates
      // against the RDAP-supported TLD list.
      if (!domain || !/^[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/.test(domain)) {
        form.setError('url', {
          type: 'manual',
          message: 'Enter a valid domain like example.com (no protocol)'
        });
        return;
      }
    }

    const statusCodes = isHttpCheck && data.expectedStatusCodes
      ? parseStatusCodes(data.expectedStatusCodes)
      : undefined;

    const headers: { [key: string]: string } = {};
    if (isHttpCheck && data.requestHeaders?.trim()) {
      data.requestHeaders.split('\n').forEach((line: string) => {
        const [key, value] = line.split(':').map((s: string) => s.trim());
        if (key && value) {
          headers[key] = value;
        }
      });
    }

    const validation: ResponseValidation = isHttpCheck ? toResponseValidation(data) : {};

    const submitData = {
      id: effectiveCheck?.id,
      name: data.name,
      url: fullUrl,
      type: data.type,
      checkFrequency: data.checkFrequency / 60, // Convert seconds to minutes (fractional for sub-minute intervals)
      ...(isHttpCheck
        ? {
          httpMethod: data.httpMethod,
          expectedStatusCodes: statusCodes,
          requestHeaders: headers,
          requestBody: data.requestBody,
          responseValidation: validation,
          cacheControlNoCache: data.cacheControlNoCache === true,
          ignoreSslErrors: data.ignoreSslErrors === true,
          ...(data.type === 'redirect' && data.redirectExpectedTarget?.trim()
            ? {
              redirectValidation: {
                expectedTarget: data.redirectExpectedTarget.trim(),
                matchMode: data.redirectMatchMode || 'contains',
              }
            }
            : data.type === 'redirect' ? { redirectValidation: null } : {}),
          maxRedirects: typeof data.maxRedirects === 'number' ? data.maxRedirects : 0,
        }
        : {}),
      immediateRecheckEnabled: data.immediateRecheckEnabled === true,
      downConfirmationAttempts: typeof data.downConfirmationAttempts === 'number' ? data.downConfirmationAttempts : undefined,
      peerConfirmDisabled: data.peerConfirmDisabled === true,
      responseTimeLimit: typeof data.responseTimeLimit === 'number' && data.responseTimeLimit > 0 ? data.responseTimeLimit : null,
      ...(isPingCheck && typeof data.pingPackets === 'number' ? { pingPackets: data.pingPackets } : {}),
      ...(isDnsCheck && !editingDnsCheck && data.dnsRecordTypes?.length ? { dnsRecordTypes: data.dnsRecordTypes } : {}),
      checkRegionOverride: data.checkRegionOverride ?? 'vps-eu-1',
      timezone: data.timezone && data.timezone !== '_utc' ? data.timezone : null,
      // null = "use default priority" (clears any stored severity on edit).
      severity: data.useDefaultPriority !== false ? null : (data.severity ?? 3),
      // Admin-only public exposure. Only send these fields when the caller is an
      // admin; the backend re-checks admin status before persisting them.
      ...(isAdmin
        ? {
            public: data.public === true,
            publicSlug: data.publicSlug?.trim() ? data.publicSlug.trim() : null,
          }
        : {}),
      ...(mode === 'create' && emailMe && !isDomainCheck ? { emailAlerts: true } : {}),
    };

    setRefusal(null);
    try {
      await onSubmit(submitData);
      form.reset();
      onClose();
    } catch (error) {
      // Parent shows error UI (e.g. ErrorModal). Keep the sheet open, and say
      // what the server refused next to the button.
      const { code, message } = (error ?? {}) as { code?: string; message?: string };
      if (message && (code === 'functions/permission-denied' || code === 'functions/invalid-argument')) {
        setRefusal(message);
      }
    }
  };

  const handleClose = () => {
    form.reset();
    setUrlProtocol(DEFAULT_URL_PROTOCOL);
    setSettingsOpen(false);
    setHttpConfigOpen(false);
    onClose();
  };

  return (
    <Sheet
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <SheetContent
        side="right"
        className="w-full max-w-full sm:max-w-lg md:max-w-xl p-0 overflow-hidden"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <SheetTitle className="sr-only">{mode === 'edit' ? 'Edit Check' : 'New Check'}</SheetTitle>
        <div className="h-full overflow-y-auto">
          <div className="p-7 sm:p-8">
            {/* Header */}
            <div className="mb-8">
              <div className="flex items-center gap-3">
                <div className="flex items-center justify-center w-8 h-8 rounded-xl bg-primary/10 shrink-0">
                  {mode === 'edit' ? (
                    <TypeIcon type={form.getValues('type')} />
                  ) : (
                    <Plus className="w-4 h-4 text-primary" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="text-lg font-semibold tracking-tight">{mode === 'edit' ? 'Edit Check' : 'New Check'}</h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {mode === 'edit' ? 'Update your check configuration' : 'Start monitoring in seconds'}
                  </p>
                </div>
              </div>
              <div className={cn("flex items-center justify-between mt-4 px-3 py-2 rounded-lg bg-white/[0.03] border border-white/5", mode !== 'edit' && "hidden sm:flex")}>
                  {mode === 'edit' && effectiveCheck?.id ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={async () => {
                            const ok = await copyToClipboard(effectiveCheck.id);
                            if (ok) {
                              setCopiedCheckId(true);
                              toast.success('Check ID copied to clipboard');
                              window.setTimeout(() => setCopiedCheckId(false), 2000);
                            } else {
                              toast.error('Failed to copy Check ID');
                            }
                          }}
                          className="cursor-pointer transition-all hover:scale-105 active:scale-95 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 rounded"
                          aria-label="Copy Check ID"
                        >
                          <Badge
                            variant="secondary"
                            className={`font-mono text-[10px] px-2 py-0.5 transition-colors ${
                              copiedCheckId
                                ? 'bg-primary/20 text-primary border-primary/30'
                                : 'hover:bg-primary/10 hover:border-primary/20'
                            }`}
                          >
                            {copiedCheckId ? (
                              <span className="flex items-center gap-1">
                                <CopyGlyph copied className="w-3 h-3" />
                                Copied
                              </span>
                            ) : (
                              <span className="flex items-center gap-1">
                                <Copy className="w-3 h-3" />
                                ID: {effectiveCheck.id.slice(0, 8)}...
                              </span>
                            )}
                          </Badge>
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="max-w-xs">
                        <span className="font-mono text-xs break-all">{effectiveCheck.id}</span>
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    <span className="text-xs text-muted-foreground">Embed a live status badge on your site</span>
                  )}
                  {mode === 'edit' && effectiveCheck?.id && effectiveCheck.type === 'domain' ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button type="button" size="sm" disabled className="shrink-0 gap-1.5 text-xs bg-primary/10 text-primary/50 border border-primary/20 cursor-not-allowed">
                          <Code2 className="w-3.5 h-3.5" />
                          Embed
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        <span className="text-xs">Embed badges aren't available for domain-only checks (no uptime data).</span>
                      </TooltipContent>
                    </Tooltip>
                  ) : mode === 'edit' && effectiveCheck?.id ? (
                    <Popover onOpenChange={setEmbedOpen}>
                      <PopoverTrigger asChild>
                        <Button type="button" size="sm" className="shrink-0 gap-1.5 text-xs bg-primary/10 text-primary hover:bg-primary/20 border border-primary/20">
                          <Code2 className="w-3.5 h-3.5" />
                          Embed
                        </Button>
                      </PopoverTrigger>
                      {embedOpen && <div className="fixed inset-0 bg-black/60 z-40" aria-hidden="true" />}
                      <PopoverContent side="bottom" align="end" className="z-50 w-[99vw] sm:w-[36rem] max-w-[36rem] p-4 sm:p-10 bg-black/60 border-white/10 shadow-2xl">
                        <BadgeEmbed checkId={effectiveCheck.id} checkName={effectiveCheck.name || effectiveCheck.url || 'unknown'} canHideBranding={paid} />
                      </PopoverContent>
                    </Popover>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button type="button" size="sm" disabled className="shrink-0 gap-1.5 text-xs bg-primary/10 text-primary/50 border border-primary/20 cursor-not-allowed">
                          <Code2 className="w-3.5 h-3.5" />
                          Embed
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        <span className="text-xs">Available after saving the check</span>
                      </TooltipContent>
                    </Tooltip>
                  )}
                </div>
            </div>

            <Form {...form}>
              <form
                onSubmit={form.handleSubmit(onFormSubmit)}
                className="space-y-6"
              >
                {/* ── Type Selector: Compact icon strip ── */}
                {/* In edit mode the type CAN be changed (URL/name/alert settings survive),
                    with one exception: converting into or out of `domain` — the backend
                    rejects that (no uptime data model overlap), so domain checks hide the
                    strip and `domain` is not offered as a target. */}
                {(mode !== 'edit' || (effectiveCheck?.type ?? 'website') !== 'domain') && (
                <FormField
                  control={form.control}
                  name="type"
                  render={({ field }) => (
                    <FormItem>
                      <div className="flex flex-wrap gap-1.5">
                        {CHECK_TYPES.filter(({ value }) =>
                          (value !== 'llm' || isAdmin) && (mode !== 'edit' || value !== 'domain')
                          // A heartbeat needs a ping token, which only a new check gets.
                          && (mode !== 'edit' || value !== 'heartbeat' || effectiveCheck?.type === 'heartbeat' || !!effectiveCheck?.heartbeatToken)
                        ).map(({ value, label, icon: Icon }) => (
                          <Tooltip key={value}>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                onClick={() => handleTypeChange(value)}
                                className={`min-w-[60px] flex flex-col items-center gap-1 py-2.5 px-3 rounded-xl text-xs font-medium transition-all cursor-pointer ${
                                  field.value === value
                                    ? 'bg-primary text-primary-foreground shadow-sm'
                                    : 'text-muted-foreground hover:text-foreground hover:bg-muted/60'
                                }`}
                              >
                                <Icon className="w-4 h-4" />
                                <span className="leading-none">{label}</span>
                                {value === 'dns' && dnsLocked && dnsUpgrade && (
                                  <span className="flex items-center gap-0.5 text-[9px] leading-none font-semibold px-1 py-0.5 rounded-full bg-primary/10 text-primary">
                                    <Lock className="size-2" />
                                    {dnsUpgrade.name}
                                  </span>
                                )}
                                {value === 'dns' && !dnsLocked && (
                                  <span className="text-[9px] leading-none font-semibold px-1 py-0.5 rounded-full bg-success/15 text-success">New</span>
                                )}
                                {value === 'heartbeat' && (
                                  <span className="text-[9px] leading-none font-semibold px-1 py-0.5 rounded-full bg-warning/15 text-warning">Preview</span>
                                )}
                                {value === 'llm' && (
                                  <span className="text-[9px] leading-none font-semibold px-1 py-0.5 rounded-full bg-warning/15 text-warning">Preview</span>
                                )}
                                {value === 'domain' && (
                                  <span className="text-[9px] leading-none font-semibold px-1 py-0.5 rounded-full bg-success/15 text-success">New</span>
                                )}
                              </button>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="text-xs">
                              {value === 'website' && 'Monitor website availability'}
                              {value === 'rest_endpoint' && 'Monitor REST APIs'}
                              {value === 'llm' && 'Monitor an LLM API: send a test prompt and check the model and reply'}
                              {value === 'redirect' && 'Monitor HTTP redirects'}
                              {value === 'tcp' && 'Check TCP port reachability'}
                              {value === 'udp' && 'Check UDP port reachability'}
                              {value === 'ping' && 'Monitor host via ICMP ping'}
                              {value === 'websocket' && 'Check WebSocket handshake'}
                              {value === 'dns' && 'Monitor DNS record changes'}
                              {value === 'heartbeat' && 'Monitor cron jobs and scheduled tasks via ping'}
                              {value === 'domain' && 'Track only domain registration expiry, with no uptime checks'}
                            </TooltipContent>
                          </Tooltip>
                        ))}
                      </div>
                      {dnsLocked && dnsUpgrade && (dnsHintOpen || field.value === 'dns') && (
                        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs">
                          <Lock className="size-3.5 shrink-0 text-primary" />
                          <span className="text-foreground">DNS checks are on {dnsUpgrade.name} and up.</span>
                          <Button asChild size="sm" variant="link" className="h-auto p-0 text-xs font-semibold cursor-pointer">
                            <Link to={billingPlansHref(dnsUpgrade.tier)}>See plans</Link>
                          </Button>
                        </div>
                      )}
                      {mode === 'edit' && field.value !== (effectiveCheck?.type ?? 'website') && (
                        <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 mt-2">
                          <p className="text-xs text-warning">
                            Changing the check type keeps the name, folder, alert settings and history,
                            but past results were recorded with the old type and settings that don't
                            apply to the new type stop being used. Review the URL and fields below before saving.
                          </p>
                        </div>
                      )}
                    </FormItem>
                  )}
                />
                )}

                {/* ── Essential Fields ── */}
                <div className="space-y-4">
                  {/* URL — hidden for heartbeat type */}
                  {isHeartbeatType ? (
                    heartbeatPingUrl ? (
                      <div className="space-y-3 rounded-lg border p-3">
                        <div className="rounded-lg border border-warning/30 bg-warning/10 p-3">
                          <p className="text-xs text-warning">
                            Heartbeat checks are still under development and may not behave reliably yet.
                          </p>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-muted-foreground">Ping URL</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            onClick={async () => {
                              const ok = await copyToClipboard(heartbeatPingUrl);
                              if (ok) {
                                setCopiedHeartbeatUrl(true);
                                toast.success('Ping URL copied to clipboard');
                                window.setTimeout(() => setCopiedHeartbeatUrl(false), 2000);
                              } else {
                                toast.error('Failed to copy Ping URL');
                              }
                            }}
                          >
                            {copiedHeartbeatUrl ? (
                              <span className="flex items-center gap-1">
                                <CopyGlyph copied className="w-3 h-3" />
                                Copied
                              </span>
                            ) : (
                              <span className="flex items-center gap-1">
                                <Copy className="w-3 h-3" />
                                Copy
                              </span>
                            )}
                          </Button>
                        </div>
                        <code className="block rounded bg-muted/50 px-2.5 py-2 text-[11px] font-mono break-all text-muted-foreground">
                          {heartbeatPingUrl}
                        </code>
                      </div>
                    ) : (
                      <div className="space-y-3 rounded-lg border border-dashed p-3">
                        <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-left">
                          <p className="text-xs text-warning">
                            Heartbeat checks are still under development and may not behave reliably yet.
                          </p>
                        </div>
                        <div className="text-center text-xs text-muted-foreground">
                          A unique ping URL will be generated after creation
                        </div>
                      </div>
                    )
                  ) : (
                  <FormField
                    control={form.control}
                    name="url"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-xs font-medium text-muted-foreground">
                          {isDnsType ? 'Domain' : isDomainType ? 'Domain to track' : isPingType ? 'Hostname or IP' : isSocketType ? 'Host and port' : isWebSocketType ? 'WebSocket URL' : 'URL to monitor'}
                        </FormLabel>
                        <FormControl>
                          {isDnsType || isDomainType ? (
                            <Input
                              {...field}
                              onChange={handleUrlChange}
                              placeholder="example.com"
                              className="h-10"
                              disabled={mode === 'edit' && isDomainType}
                            />
                          ) : (
                          <div className="flex">
                            {(isHttpType || isWebSocketType) ? (
                              <Select
                                value={urlProtocol}
                                onValueChange={(value) => setUrlProtocol(value as UrlProtocol)}
                              >
                                <SelectTrigger className="h-10! rounded-r-none border-r-0 px-2.5 text-xs font-mono w-auto">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {isHttpType ? (
                                    <>
                                      <SelectItem value="https://">https://</SelectItem>
                                      <SelectItem value="http://">http://</SelectItem>
                                    </>
                                  ) : (
                                    <>
                                      <SelectItem value="wss://">wss://</SelectItem>
                                      <SelectItem value="ws://">ws://</SelectItem>
                                    </>
                                  )}
                                </SelectContent>
                              </Select>
                            ) : (
                              <div className="h-10 rounded-l-lg border border-r-0 px-2.5 text-xs font-mono flex items-center text-muted-foreground bg-muted/30">
                                {watchType === 'tcp' ? 'tcp://' : watchType === 'ping' ? 'ping://' : 'udp://'}
                              </div>
                            )}
                            <Input
                              {...field}
                              onChange={handleUrlChange}
                              placeholder={isPingType ? 'example.com or 1.2.3.4' : isSocketType ? 'example.com:443' : isWebSocketType ? 'example.com/ws' : 'example.com'}
                              className="h-10 rounded-l-none"
                            />
                          </div>
                          )}
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  )}

                  {/* Display name */}
                  <FormField
                    control={form.control}
                    name="name"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-xs font-medium text-muted-foreground">Display name</FormLabel>
                        <FormControl>
                          <Input
                            {...field}
                            onChange={(e) => {
                              field.onChange(e);
                              userEditedName.current = true;
                            }}
                            placeholder={isHeartbeatType ? "e.g. Nightly Backup Job" : "Auto-generated from URL"}
                            className="h-10"
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  {/* Redirect target (only for redirect type, essential for this type) */}
                  {isRedirectType && (
                    <div className="space-y-4">
                      <FormField
                        control={form.control}
                        name="redirectExpectedTarget"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-xs font-medium text-muted-foreground">Expected redirect target</FormLabel>
                            <FormControl>
                              <Input
                                {...field}
                                placeholder="e.g., mydomain.com or https://mydomain.com/page"
                                className="h-10"
                              />
                            </FormControl>
                            <FormDescription className="text-xs">
                              Leave empty to just verify a redirect occurs.
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="redirectMatchMode"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-xs font-medium text-muted-foreground">Match mode</FormLabel>
                            <Select value={field.value || 'contains'} onValueChange={field.onChange}>
                              <FormControl>
                                <SelectTrigger className="h-10 text-sm">
                                  <SelectValue />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                <SelectItem value="contains">Contains (default)</SelectItem>
                                <SelectItem value="exact">Exact match</SelectItem>
                              </SelectContent>
                            </Select>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                  )}

                  {/* DNS record type selector (only for DNS type) */}
                  {isDnsType && (
                    <div className="space-y-2">
                      <FormLabel>Record Types</FormLabel>
                      <div className="flex flex-wrap gap-1.5">
                        {(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA'] as const).map((rt) => {
                          const currentTypes = form.watch('dnsRecordTypes') ?? ['A'];
                          const selected = currentTypes.includes(rt);
                          return (
                            <button
                              key={rt}
                              type="button"
                              disabled={editingDnsCheck}
                              aria-pressed={selected}
                              className={`px-2.5 py-1 rounded-md text-xs font-mono border transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                                selected
                                  ? 'bg-primary text-primary-foreground border-primary'
                                  : 'bg-muted text-muted-foreground border-border hover:border-primary/50'
                              }`}
                              onClick={() => {
                                const current = form.getValues('dnsRecordTypes') ?? ['A'];
                                if (selected) {
                                  const next = current.filter((t: string) => t !== rt);
                                  form.setValue('dnsRecordTypes', next.length > 0 ? next : ['A']);
                                } else {
                                  form.setValue('dnsRecordTypes', [...current, rt]);
                                }
                              }}
                            >
                              {rt}
                            </button>
                          );
                        })}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {editingDnsCheck
                          ? "Record types can't be changed on an existing check yet."
                          : 'Select which DNS record types to monitor for changes'}
                      </p>
                    </div>
                  )}
                </div>

                {mode === 'create' && !isDomainType && newCheckAlerts && (
                  <NewCheckAlerts {...newCheckAlerts} emailMe={emailMe} onEmailMeChange={setEmailMe} />
                )}

                {refusal && (
                  <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {refusal}
                  </p>
                )}

                {/* ── Submit Button (primary action, above the fold) ── */}
                <Button
                  type="submit"
                  disabled={loading || (isDnsType && dnsLocked)}
                  className="w-full h-11 text-sm font-medium"
                >
                  {loading ? (
                    <>
                      <Zap className="w-4 h-4 mr-2 animate-pulse" />
                      {mode === 'edit' ? 'Saving...' : 'Adding...'}
                    </>
                  ) : (
                    <>
                      {mode === 'edit' ? <Check className="w-4 h-4 mr-2" /> : <Plus className="w-4 h-4 mr-2" />}
                      {mode === 'edit' ? 'Save Changes' : 'Add Check'}
                    </>
                  )}
                </Button>

                {/* ── Admin-only: public landing page ── */}
                {isAdmin && !isDomainType && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.04] p-4 space-y-3">
                    <FormField
                      control={form.control}
                      name="public"
                      render={({ field }) => (
                        <FormItem className="flex items-center justify-between gap-3 space-y-0">
                          <div className="space-y-0.5">
                            <FormLabel className="flex items-center gap-1.5 text-sm">
                              <Shield className="w-3.5 h-3.5 text-amber-500" />
                              Public landing page
                              <Badge variant="outline" className="ml-1 text-[10px] uppercase tracking-wider">Admin</Badge>
                            </FormLabel>
                            <FormDescription className="text-xs">
                              Surface this check at exit1.dev/status for SEO. Updates hourly.
                            </FormDescription>
                          </div>
                          <FormControl>
                            <Switch checked={field.value === true} onCheckedChange={field.onChange} />
                          </FormControl>
                        </FormItem>
                      )}
                    />
                    {watchPublic && (
                      <FormField
                        control={form.control}
                        name="publicSlug"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-xs text-muted-foreground">URL slug (optional)</FormLabel>
                            <FormControl>
                              <Input
                                placeholder="defaults to the hostname, e.g. github.com"
                                {...field}
                                value={field.value ?? ''}
                              />
                            </FormControl>
                            <FormDescription className="text-xs">
                              Lives at exit1.dev/status/&lt;slug&gt;. Leave blank to use the URL hostname.
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}
                  </div>
                )}

                {/* ── Settings (collapsible) ── */}
                {/* Domain-only checks have no per-check settings — alert thresholds
                    live on the Domain Intelligence page. */}
                {!isDomainType && (
                <Collapsible open={settingsOpen} onOpenChange={setSettingsOpen}>
                  <CollapsibleTrigger className="flex items-center gap-2 w-full py-3 group cursor-pointer">
                    <div className="h-px flex-1 bg-border/60" />
                    <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors px-2">
                      <Settings className="w-3.5 h-3.5" />
                      Settings
                      <ChevronDown className={`w-3.5 h-3.5 transition-transform ${settingsOpen ? 'rotate-180' : ''}`} />
                    </span>
                    <div className="h-px flex-1 bg-border/60" />
                  </CollapsibleTrigger>

                  <CollapsibleContent className="space-y-5 pt-2">
                    {/* Schedule & Region */}
                    <div className="rounded-xl bg-muted/20 border border-border/30 p-4 space-y-4">
                      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        <Clock className="w-3.5 h-3.5" />
                        Schedule
                      </div>

                      <FormField
                        control={form.control}
                        name="checkFrequency"
                        render={({ field }) => (
                          <FormItem>
                            <div className="flex items-center justify-between">
                              <FormLabel className="text-xs font-medium flex items-center gap-1.5">
                                Check every
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                  </TooltipTrigger>
                                  <TooltipContent side="top" className="max-w-[240px]">
                                    <p className="text-xs">Checks run on a shared schedule, so actual intervals are approximate.</p>
                                  </TooltipContent>
                                </Tooltip>
                              </FormLabel>
                            </div>
                            <FormControl>
                              <CheckIntervalSelector
                                value={field.value}
                                onChange={field.onChange}
                                helperText={isHeartbeatType
                                  ? heartbeatAlertText(field.value, form.watch('downConfirmationAttempts') || undefined, form.watch('immediateRecheckEnabled') !== false)
                                  : undefined}
                                label=""
                                minSeconds={isDnsType ? dnsFormFloor : minCheckIntervalSeconds}
                                tierForInterval={isDnsType ? cheapestDnsTier : undefined}
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />

                      {canPickRegion ? (
                        <FormField
                          control={form.control}
                          name="checkRegionOverride"
                          render={({ field }) => (
                            <FormItem>
                              <div className="flex items-center justify-between gap-4">
                                <FormLabel className="text-xs font-medium flex items-center gap-1.5 whitespace-nowrap">
                                  <MapPin className="w-3 h-3" />
                                  Region
                                </FormLabel>
                                <Select
                                  value={field.value === 'vps-us-1' ? 'vps-us-1' : 'vps-eu-1'}
                                  onValueChange={field.onChange}
                                >
                                  <FormControl>
                                    <SelectTrigger className="h-8 text-xs w-auto min-w-[200px]">
                                      <SelectValue />
                                    </SelectTrigger>
                                  </FormControl>
                                  <SelectContent>
                                    <SelectItem value="vps-eu-1">Europe eu-1, Frankfurt, DE</SelectItem>
                                    <SelectItem value="vps-us-1">America us-1, Boston, US</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      ) : (
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium flex items-center gap-1.5">
                            <MapPin className="w-3 h-3" />
                            Region
                          </span>
                          <span className="text-xs text-muted-foreground">
                            Europe eu-1, Frankfurt, DE
                          </span>
                        </div>
                      )}

                      <FormField
                        control={form.control}
                        name="timezone"
                        render={({ field }) => (
                          <FormItem>
                            <div className="flex items-center justify-between gap-4">
                              <FormLabel className="text-xs font-medium whitespace-nowrap">
                                Alert timezone
                              </FormLabel>
                              <Select value={field.value || '_utc'} onValueChange={field.onChange}>
                                <FormControl>
                                  <SelectTrigger className="h-8 text-xs w-auto min-w-[160px]">
                                    <SelectValue placeholder="UTC (default)" />
                                  </SelectTrigger>
                                </FormControl>
                                <SelectContent>
                                  {TIMEZONE_OPTIONS.map((tz) => (
                                    <SelectItem key={tz.value} value={tz.value}>
                                      {tz.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>

                    {/* Alert Behavior */}
                    <div className="rounded-xl bg-muted/20 border border-border/30 p-4 space-y-4">
                      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        <Shield className="w-3.5 h-3.5" />
                        Alert behavior
                      </div>

                      <FormField
                        control={form.control}
                        name="useDefaultPriority"
                        render={({ field }) => (
                          <FormItem>
                            <div className="flex items-center justify-between">
                              <FormLabel className="text-xs font-medium flex items-center gap-1.5 cursor-pointer">
                                Use default priority
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                  </TooltipTrigger>
                                  <TooltipContent side="top" className="max-w-[260px]">
                                    <p className="text-xs">Alerts use each integration's own priority setting, with outages always sent at least at High. Switch off to pick a P1 to P5 severity for this check instead.</p>
                                  </TooltipContent>
                                </Tooltip>
                              </FormLabel>
                              <FormControl>
                                <Switch
                                  checked={field.value !== false}
                                  onCheckedChange={(checked) => field.onChange(checked)}
                                />
                              </FormControl>
                            </div>
                          </FormItem>
                        )}
                      />

                      <FormField
                        control={form.control}
                        name="severity"
                        render={({ field }) => {
                          const severityValue = (typeof field.value === 'number' ? field.value : 3) as 1 | 2 | 3 | 4 | 5;
                          const usesDefault = form.watch('useDefaultPriority') !== false;
                          return (
                            <FormItem className={usesDefault ? 'opacity-40 pointer-events-none select-none' : undefined}>
                              <div className="flex items-center justify-between gap-4">
                                <FormLabel className="text-xs font-medium flex items-center gap-1.5">
                                  Severity
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="max-w-[260px]">
                                      <p className="text-xs">How important this check is. Severity caps every alert this check sends: Pushover pages P1 outages at Emergency until acknowledged, P2 outages alert at High, P3 never goes above Normal, and P4-P5 stay quiet. Warnings (like an expiring certificate) and recoveries never bypass quiet hours.</p>
                                    </TooltipContent>
                                  </Tooltip>
                                </FormLabel>
                                <span className="text-xs text-muted-foreground">{usesDefault ? 'Default' : SEVERITY_LABELS[severityValue]}</span>
                              </div>
                              <FormControl>
                                <Slider
                                  min={1}
                                  max={5}
                                  step={1}
                                  disabled={usesDefault}
                                  value={[severityValue]}
                                  onValueChange={(values) => field.onChange(values[0])}
                                />
                              </FormControl>
                              <div className="flex justify-between px-0.5 text-[10px] text-muted-foreground/70">
                                <span>P1</span>
                                <span>P2</span>
                                <span>P3</span>
                                <span>P4</span>
                                <span>P5</span>
                              </div>
                            </FormItem>
                          );
                        }}
                      />

                      {!isHeartbeatType && (
                      <FormField
                        control={form.control}
                        name="immediateRecheckEnabled"
                        render={({ field }) => (
                          <FormItem>
                            <div className="flex items-center justify-between">
                              <FormLabel className="text-xs font-medium flex items-center gap-1.5 cursor-pointer">
                                Immediate recheck
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                  </TooltipTrigger>
                                  <TooltipContent side="top" className="max-w-[220px]">
                                    <p className="text-xs">Automatically re-checks failed endpoints after 30 seconds to confirm it was a real outage.</p>
                                  </TooltipContent>
                                </Tooltip>
                              </FormLabel>
                              <FormControl>
                                <Switch
                                  checked={field.value === true}
                                  onCheckedChange={(checked) => field.onChange(checked)}
                                />
                              </FormControl>
                            </div>
                          </FormItem>
                        )}
                      />
                      )}

                      <FormField
                        control={form.control}
                        name="downConfirmationAttempts"
                        render={({ field }) => (
                          <FormItem>
                            <div className="flex items-center justify-between gap-4">
                              <FormLabel className="text-xs font-medium flex items-center gap-1.5">
                                Confirm down after
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                  </TooltipTrigger>
                                  <TooltipContent side="top" className="max-w-[220px]">
                                    <p className="text-xs">Number of consecutive failures required before marking as offline. Range: 1-99.</p>
                                  </TooltipContent>
                                </Tooltip>
                              </FormLabel>
                              <div className="flex items-center gap-2">
                                <FormControl>
                                  <Input
                                    type="text"
                                    inputMode="numeric"
                                    pattern="[0-9]*"
                                    {...field}
                                    value={typeof field.value === 'number' ? field.value : ''}
                                    onChange={(e) => {
                                      const raw = e.target.value.replace(/[^0-9]/g, '');
                                      if (raw === '') {
                                        field.onChange('');
                                      } else {
                                        const num = parseInt(raw, 10);
                                        if (num >= 1 && num <= 99) {
                                          field.onChange(num);
                                        }
                                      }
                                    }}
                                    className="h-8 w-16 text-base md:text-xs text-center"
                                  />
                                </FormControl>
                                <span className="text-xs text-muted-foreground">failures</span>
                              </div>
                            </div>
                          </FormItem>
                        )}
                      />

                      {!isHeartbeatType && (
                      <FormField
                        control={form.control}
                        name="peerConfirmDisabled"
                        render={({ field }) => (
                          <FormItem>
                            <div className="flex items-center justify-between">
                              <FormLabel className="text-xs font-medium flex items-center gap-1.5 cursor-pointer">
                                Disable peer confirmation
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                  </TooltipTrigger>
                                  <TooltipContent side="top" className="max-w-[260px]">
                                    <p className="text-xs">Skip cross-region confirmation for this check. Use only if your endpoint legitimately responds differently from different geographies (e.g., geo-blocked content).</p>
                                  </TooltipContent>
                                </Tooltip>
                              </FormLabel>
                              <FormControl>
                                <Switch
                                  checked={field.value === true}
                                  onCheckedChange={(checked) => field.onChange(checked)}
                                />
                              </FormControl>
                            </div>
                          </FormItem>
                        )}
                      />
                      )}

                      {!isHeartbeatType && (
                      <FormField
                        control={form.control}
                        name="responseTimeLimit"
                        render={({ field }) => (
                          <FormItem>
                            <div className="flex items-center justify-between gap-4">
                              <FormLabel className="text-xs font-medium flex items-center gap-1.5">
                                Max response time
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                  </TooltipTrigger>
                                  <TooltipContent side="top" className="max-w-[220px]">
                                    <p className="text-xs">
                                      {isPingType
                                        ? 'If ping latency exceeds this, the check is marked as down.'
                                        : 'If response time exceeds this, the check is marked as down.'}
                                      {' '}Leave empty to disable.
                                    </p>
                                  </TooltipContent>
                                </Tooltip>
                              </FormLabel>
                              <div className="flex items-center gap-2">
                                <FormControl>
                                  <Input
                                    type="text"
                                    inputMode="numeric"
                                    pattern="[0-9]*"
                                    placeholder="Off"
                                    {...field}
                                    value={typeof field.value === 'number' ? field.value : ''}
                                    onChange={(e) => {
                                      const raw = e.target.value.replace(/[^0-9]/g, '');
                                      if (raw === '') {
                                        field.onChange('');
                                      } else {
                                        const num = parseInt(raw, 10);
                                        if (num >= 0 && num <= 30000) {
                                          field.onChange(num);
                                        }
                                      }
                                    }}
                                    className="h-8 w-20 text-base md:text-xs text-center"
                                  />
                                </FormControl>
                                <span className="text-xs text-muted-foreground">ms</span>
                              </div>
                            </div>
                          </FormItem>
                        )}
                      />
                      )}

                      {isPingType && (
                        <FormField
                          control={form.control}
                          name="pingPackets"
                          render={({ field }) => (
                            <FormItem>
                              <div className="flex items-center justify-between gap-4">
                                <FormLabel className="text-xs font-medium flex items-center gap-1.5">
                                  Ping packets
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="max-w-[220px]">
                                      <p className="text-xs">ICMP packets per check (1-5). More packets reduce false alerts from transient packet loss.</p>
                                    </TooltipContent>
                                  </Tooltip>
                                </FormLabel>
                                <FormControl>
                                  <Input
                                    type="text"
                                    inputMode="numeric"
                                    pattern="[0-9]*"
                                    {...field}
                                    value={typeof field.value === 'number' ? field.value : ''}
                                    onChange={(e) => {
                                      const raw = e.target.value.replace(/[^0-9]/g, '');
                                      if (raw === '') {
                                        field.onChange('');
                                      } else {
                                        const num = parseInt(raw, 10);
                                        if (num >= 1 && num <= 5) {
                                          field.onChange(num);
                                        }
                                      }
                                    }}
                                    className="h-8 w-16 text-base md:text-xs text-center"
                                  />
                                </FormControl>
                              </div>
                            </FormItem>
                          )}
                        />
                      )}
                    </div>

                    {/* Provider presets (LLM type only) */}
                    {isLlmType && (
                      <div className="rounded-xl bg-primary/[0.04] border border-primary/20 p-4 space-y-3">
                        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                          <Sparkles className="w-3.5 h-3.5" />
                          Provider preset
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {LLM_PRESETS.map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => applyLlmPreset(preset.id)}
                              className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-border/60 bg-background/40 text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors cursor-pointer"
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Fills the URL, auth header, a canary prompt, and a model-match assertion.
                          Replace <span className="font-mono">YOUR_API_KEY</span> in the headers below.
                          The key is stored with the check, so use a scoped, low-limit key.
                        </p>
                      </div>
                    )}

                    {/* HTTP Configuration (only for HTTP types) */}
                    {isHttpType && (
                      <div className="rounded-xl bg-muted/20 border border-border/30 p-4 space-y-4">
                        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                          <Send className="w-3.5 h-3.5" />
                          {isLlmType ? 'Request configuration' : 'HTTP configuration'}
                        </div>

                        {!isRedirectType && (
                          <FormField
                            control={form.control}
                            name="httpMethod"
                            render={({ field }) => (
                              <FormItem>
                                <div className="flex items-center justify-between gap-4">
                                  <FormLabel className="text-xs font-medium">Method</FormLabel>
                                  <Select value={field.value} onValueChange={field.onChange}>
                                    <FormControl>
                                      <SelectTrigger className="h-8 text-xs w-auto min-w-[100px]">
                                        <SelectValue placeholder="Method" />
                                      </SelectTrigger>
                                    </FormControl>
                                    <SelectContent>
                                      <SelectItem value="GET">GET</SelectItem>
                                      <SelectItem value="POST">POST</SelectItem>
                                      <SelectItem value="PUT">PUT</SelectItem>
                                      <SelectItem value="PATCH">PATCH</SelectItem>
                                      <SelectItem value="DELETE">DELETE</SelectItem>
                                      <SelectItem value="HEAD">HEAD</SelectItem>
                                    </SelectContent>
                                  </Select>
                                </div>
                              </FormItem>
                            )}
                          />
                        )}

                        <FormField
                          control={form.control}
                          name="expectedStatusCodes"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel className="text-xs font-medium">Expected status codes</FormLabel>
                              <FormControl>
                                <Input
                                  {...field}
                                  placeholder="200, 201, 204, 301-308"
                                  className="h-8 text-base md:text-xs font-mono"
                                />
                              </FormControl>
                              <FormDescription className="text-xs">
                                Commas separate codes, dashes for ranges
                              </FormDescription>
                              <FormMessage />
                            </FormItem>
                          )}
                        />

                        <FormField
                          control={form.control}
                          name="cacheControlNoCache"
                          render={({ field }) => (
                            <FormItem>
                              <div className="flex items-center justify-between">
                                <FormLabel className="text-xs font-medium flex items-center gap-1.5 cursor-pointer">
                                  Force no-cache
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="max-w-[220px]">
                                      <p className="text-xs">Adds Cache-Control: no-cache to requests. Use when your site is heavily cached.</p>
                                    </TooltipContent>
                                  </Tooltip>
                                </FormLabel>
                                <FormControl>
                                  <Switch
                                    checked={field.value === true}
                                    onCheckedChange={(checked) => field.onChange(checked)}
                                  />
                                </FormControl>
                              </div>
                            </FormItem>
                          )}
                        />

                        <FormField
                          control={form.control}
                          name="ignoreSslErrors"
                          render={({ field }) => (
                            <FormItem>
                              <div className="flex items-center justify-between">
                                <FormLabel className="text-xs font-medium flex items-center gap-1.5 cursor-pointer">
                                  Ignore SSL errors
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="max-w-[220px]">
                                      <p className="text-xs">Accepts expired, self-signed or mismatched certificates and turns off SSL alerts for this check. Use for internal or home servers.</p>
                                    </TooltipContent>
                                  </Tooltip>
                                </FormLabel>
                                <FormControl>
                                  <Switch
                                    checked={field.value === true}
                                    onCheckedChange={(checked) => field.onChange(checked)}
                                  />
                                </FormControl>
                              </div>
                            </FormItem>
                          )}
                        />

                        <FormField
                          control={form.control}
                          name="maxRedirects"
                          render={({ field }) => (
                            <FormItem>
                              <div className="flex items-center justify-between gap-4">
                                <FormLabel className="text-xs font-medium flex items-center gap-1.5">
                                  Follow redirects
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Info className="h-3 w-3 text-muted-foreground cursor-help" />
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="max-w-[240px]">
                                      <p className="text-xs">Follow up to N redirects and check the final response. Useful when your URL passes through load balancers or CDN redirects. Set to 0 to only check the first response.</p>
                                    </TooltipContent>
                                  </Tooltip>
                                </FormLabel>
                                <Select
                                  value={String(field.value ?? 0)}
                                  onValueChange={(v) => field.onChange(Number(v))}
                                >
                                  <FormControl>
                                    <SelectTrigger className="h-8 text-xs w-auto min-w-[100px]">
                                      <SelectValue />
                                    </SelectTrigger>
                                  </FormControl>
                                  <SelectContent>
                                    <SelectItem value="0">Don't follow</SelectItem>
                                    <SelectItem value="1">1 redirect</SelectItem>
                                    <SelectItem value="2">2 redirects</SelectItem>
                                    <SelectItem value="3">3 redirects</SelectItem>
                                    <SelectItem value="5">5 redirects</SelectItem>
                                    <SelectItem value="10">10 redirects</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                            </FormItem>
                          )}
                        />

                        {/* Sub-collapsibles for rarely-used fields */}
                        <Collapsible open={httpConfigOpen} onOpenChange={setHttpConfigOpen}>
                          <CollapsibleTrigger className="flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer py-1">
                            <ChevronDown className={`w-3 h-3 transition-transform ${httpConfigOpen ? 'rotate-180' : ''}`} />
                            Headers, body & validation
                          </CollapsibleTrigger>
                          <CollapsibleContent className="space-y-4 pt-3">
                            <FormField
                              control={form.control}
                              name="requestHeaders"
                              render={({ field }) => (
                                <FormItem>
                                  <FormLabel className="text-xs font-medium">Request headers</FormLabel>
                                  <FormControl>
                                    <Textarea
                                      {...field}
                                      placeholder={"Authorization: Bearer token\nContent-Type: application/json"}
                                      rows={2}
                                      className="text-base md:text-xs font-mono"
                                    />
                                  </FormControl>
                                  <FormDescription className="text-xs">
                                    One header per line as <span className="font-mono">Key: value</span>
                                  </FormDescription>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />

                            {!isRedirectType && ['POST', 'PUT', 'PATCH'].includes(watchHttpMethod || '') && (
                              <FormField
                                control={form.control}
                                name="requestBody"
                                render={({ field }) => (
                                  <FormItem>
                                    <FormLabel className="text-xs font-medium">Request body</FormLabel>
                                    <FormControl>
                                      <Textarea
                                        {...field}
                                        placeholder='{"key": "value"}'
                                        rows={3}
                                        className="text-base md:text-xs font-mono"
                                      />
                                    </FormControl>
                                    <FormMessage />
                                  </FormItem>
                                )}
                              />
                            )}

                            {!isRedirectType && (
                              <div className="space-y-3 rounded-lg border border-border/40 p-3">
                                <div className="text-xs font-medium text-muted-foreground">Response text</div>
                                <div className="flex items-start gap-2">
                                  <FormField
                                    control={form.control}
                                    name="containsTextMode"
                                    render={({ field }) => (
                                      <FormItem className="shrink-0">
                                        <Select value={field.value || 'all'} onValueChange={field.onChange}>
                                          <FormControl>
                                            <SelectTrigger className="h-8 text-xs w-auto min-w-[150px]">
                                              <SelectValue />
                                            </SelectTrigger>
                                          </FormControl>
                                          <SelectContent>
                                            <SelectItem value="all">Must contain all</SelectItem>
                                            <SelectItem value="any">Must contain any</SelectItem>
                                          </SelectContent>
                                        </Select>
                                      </FormItem>
                                    )}
                                  />
                                  <FormField
                                    control={form.control}
                                    name="containsText"
                                    render={({ field }) => (
                                      <FormItem className="flex-1">
                                        <FormControl>
                                          <Input
                                            {...field}
                                            placeholder={isLlmType ? 'PONG' : 'success,online,healthy'}
                                            className="h-8 text-base md:text-xs"
                                          />
                                        </FormControl>
                                        <FormMessage />
                                      </FormItem>
                                    )}
                                  />
                                </div>
                                <FormField
                                  control={form.control}
                                  name="notContainsText"
                                  render={({ field }) => (
                                    <FormItem>
                                      <FormLabel className="text-xs font-normal text-muted-foreground">Must not contain</FormLabel>
                                      <FormControl>
                                        <Input
                                          {...field}
                                          placeholder="error,maintenance"
                                          className="h-8 text-base md:text-xs"
                                        />
                                      </FormControl>
                                      <FormMessage />
                                    </FormItem>
                                  )}
                                />
                                <FormDescription className="text-xs">
                                  Comma-separated, case-insensitive. Only the first part of a large response is searched.
                                </FormDescription>
                              </div>
                            )}

                            {!isRedirectType && (
                              <div className="space-y-3 rounded-lg border border-border/40 p-3">
                                <div className="flex items-center justify-between gap-2">
                                  <div className="text-xs font-medium text-muted-foreground">
                                    JSON assertions
                                    {isLlmType && <span className="ml-1.5 text-muted-foreground/70">(assert the served model to catch silent fallback)</span>}
                                  </div>
                                  {jsonAssertionFields.fields.length > 1 && (
                                    <FormField
                                      control={form.control}
                                      name="jsonAssertionsMode"
                                      render={({ field }) => (
                                        <FormItem className="shrink-0">
                                          <Select value={field.value || 'all'} onValueChange={field.onChange}>
                                            <FormControl>
                                              <SelectTrigger className="h-7 text-xs w-auto min-w-[130px]">
                                                <SelectValue />
                                              </SelectTrigger>
                                            </FormControl>
                                            <SelectContent>
                                              <SelectItem value="all">All must pass</SelectItem>
                                              <SelectItem value="any">Any can pass</SelectItem>
                                            </SelectContent>
                                          </Select>
                                        </FormItem>
                                      )}
                                    />
                                  )}
                                </div>
                                {jsonAssertionFields.fields.map((row, index) => {
                                  const operator = watchJsonAssertions?.[index]?.operator ?? 'equals';
                                  const numeric = NUMERIC_JSON_PATH_OPERATORS.has(operator);
                                  return (
                                    <div key={row.id} className="space-y-2">
                                      <div className="flex items-start gap-2">
                                        <FormField
                                          control={form.control}
                                          name={`jsonAssertions.${index}.path`}
                                          render={({ field }) => (
                                            <FormItem className="flex-1">
                                              <FormControl>
                                                <Input
                                                  {...field}
                                                  aria-label={`JSONPath ${index + 1}`}
                                                  placeholder={isLlmType ? '$.model' : '$.data.status'}
                                                  className="h-8 text-base md:text-xs font-mono"
                                                />
                                              </FormControl>
                                              <FormMessage />
                                            </FormItem>
                                          )}
                                        />
                                        {jsonAssertionFields.fields.length > 1 && (
                                          <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className="h-8 w-8 shrink-0 p-0 text-muted-foreground"
                                            aria-label={`Remove assertion ${index + 1}`}
                                            onClick={() => jsonAssertionFields.remove(index)}
                                          >
                                            <X className="h-3.5 w-3.5" />
                                          </Button>
                                        )}
                                      </div>
                                      <div className="flex items-start gap-2">
                                        <FormField
                                          control={form.control}
                                          name={`jsonAssertions.${index}.operator`}
                                          render={({ field }) => (
                                            <FormItem className="shrink-0">
                                              <Select value={field.value || 'equals'} onValueChange={field.onChange}>
                                                <FormControl>
                                                  <SelectTrigger className="h-8 text-xs w-auto min-w-[110px]">
                                                    <SelectValue />
                                                  </SelectTrigger>
                                                </FormControl>
                                                <SelectContent>
                                                  {JSON_PATH_OPERATORS.map((op) => (
                                                    <SelectItem key={op} value={op}>{JSON_PATH_OPERATOR_LABELS[op]}</SelectItem>
                                                  ))}
                                                </SelectContent>
                                              </Select>
                                            </FormItem>
                                          )}
                                        />
                                        {operator !== 'exists' && (
                                          <FormField
                                            control={form.control}
                                            name={`jsonAssertions.${index}.expectedValue`}
                                            render={({ field }) => (
                                              <FormItem className="flex-1">
                                                <FormControl>
                                                  <Input
                                                    {...field}
                                                    inputMode={numeric ? 'decimal' : undefined}
                                                    placeholder={numeric ? '300000' : isLlmType ? 'claude-opus-4-8' : 'expected value'}
                                                    className="h-8 text-base md:text-xs font-mono"
                                                  />
                                                </FormControl>
                                                <FormMessage />
                                              </FormItem>
                                            )}
                                          />
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                                <div className="flex items-center justify-between gap-2">
                                  <p className="text-xs text-muted-foreground">
                                    Path into the JSON response, e.g. <span className="font-mono">$.engines['mail-intake'].sinceMs</span>
                                  </p>
                                  {jsonAssertionFields.fields.length < 20 && (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 shrink-0 gap-1 text-xs"
                                      onClick={() => jsonAssertionFields.append(EMPTY_JSON_ASSERTION)}
                                    >
                                      <Plus className="h-3.5 w-3.5" />
                                      Add assertion
                                    </Button>
                                  )}
                                </div>
                              </div>
                            )}
                          </CollapsibleContent>
                        </Collapsible>
                      </div>
                    )}
                  </CollapsibleContent>
                </Collapsible>
                )}

                {isDomainType && (
                  <p className="text-xs text-muted-foreground">
                    Domain-only checks track registration expiry via RDAP every few hours.
                    No uptime probes are sent. Configure alert thresholds from the Domain
                    Intelligence page after creating the entry.
                  </p>
                )}

              </form>
            </Form>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function TypeIcon({ type }: { type?: string }) {
  if (type === 'rest_endpoint') return <Code className="w-4 h-4 text-primary" />;
  if (type === 'llm') return <Sparkles className="w-4 h-4 text-primary" />;
  if (type === 'tcp') return <Server className="w-4 h-4 text-primary" />;
  if (type === 'udp') return <Radio className="w-4 h-4 text-primary" />;
  if (type === 'ping') return <Activity className="w-4 h-4 text-primary" />;
  if (type === 'websocket') return <Zap className="w-4 h-4 text-primary" />;
  if (type === 'redirect') return <ArrowRight className="w-4 h-4 text-primary" />;
  if (type === 'dns') return <Search className="w-4 h-4 text-primary" />;
  if (type === 'heartbeat') return <HeartPulse className="w-4 h-4 text-primary" />;
  if (type === 'domain') return <FileBadge className="w-4 h-4 text-primary" />;
  return <Globe className="w-4 h-4 text-primary" />;
}
