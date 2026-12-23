import { useState, useCallback, useRef, useMemo } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Button,
  Textarea,
  Label,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  Progress,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui';
import { Upload, FileText, AlertCircle, CheckCircle2, XCircle, Download, Globe, Code, ArrowRight, Server, Radio, Wifi, Activity, ArrowRightLeft } from 'lucide-react';
import { apiClient } from '../../api/client';
import type { AddWebsiteRequest } from '../../api/types';
import { trackEvent } from '../../lib/analytics';
import { ImportedAlerts, type ImportAlerts } from './ImportedAlerts';
import { UptimeRobotImport, type ImportPlan } from './UptimeRobotImport';
import {
  contentLooksLikeCSV,
  parseCSV,
  parsePlainText,
  parseUptimeRobotTemplate,
  TEMPLATE_BY_TYPE,
  type CheckType,
  type ParsedImport,
} from '../../lib/bulk-import';

const CHECK_TYPE_OPTIONS: { value: CheckType; label: string; icon: React.ElementType }[] = [
  { value: 'website', label: 'Website', icon: Globe },
  { value: 'rest_endpoint', label: 'API Endpoint', icon: Code },
  { value: 'redirect', label: 'Redirect', icon: ArrowRight },
  { value: 'tcp', label: 'TCP Port', icon: Server },
  { value: 'udp', label: 'UDP Port', icon: Radio },
  { value: 'ping', label: 'Ping', icon: Activity },
  { value: 'websocket', label: 'WebSocket', icon: Wifi },
];

const URL_PLACEHOLDERS: Record<CheckType, string> = {
  website: `https://example.com\nhttps://api.example.com/health\nexample.org, My Website`,
  rest_endpoint: `https://api.example.com/health\nhttps://api.example.com/status, Status API`,
  redirect: `https://old.example.com\nhttps://legacy.example.com, Legacy Site\nexample.org/old-page`,
  tcp: `db.example.com:5432\nredis.example.com:6379, Redis`,
  udp: `dns.example.com:53\nntp.example.com:123, NTP`,
  ping: `server.example.com\n8.8.8.8, Google DNS`,
  websocket: `wss://ws.example.com/feed\nwss://realtime.example.com/socket, Realtime`,
};

const CSV_PLACEHOLDERS: Record<CheckType, string> = {
  website: `name,url,expected_status_codes,check_frequency\nMy Site,https://example.com,200,5\nBlog,https://blog.example.com,200;301,15`,
  rest_endpoint: `name,url,http_method,expected_status_codes,response_json_path,response_expected_value\nHealth,https://api.example.com/health,GET,200,$.status,"ok"`,
  redirect: `name,url,redirect_expected_target,redirect_match_mode,expected_status_codes\nRadio Christmas,https://streaming.radiochristmas.co.uk/RadioChristmas,radioxmaslive.radioca.st/stream,contains,302\nThe90s,https://streaming.radiochristmas.co.uk/The90sBiggestAnthems,7k1xgurghg0uv,contains,302`,
  tcp: `name,url,check_frequency\nDatabase,db.example.com:5432,5`,
  udp: `name,url,check_frequency\nDNS,dns.example.com:53,15`,
  ping: `name,url,check_frequency\nServer,server.example.com,5`,
  websocket: `name,url,check_frequency\nFeed,wss://ws.example.com/feed,10`,
};

const WEB_ADDRESS_HINT = 'URLs without http(s):// will have https:// added automatically.';

const ADDRESS_HINTS: Record<CheckType, string> = {
  website: WEB_ADDRESS_HINT,
  rest_endpoint: WEB_ADDRESS_HINT,
  redirect: WEB_ADDRESS_HINT,
  tcp: 'Write the host and port, like db.example.com:5432.',
  udp: 'Write the host and port, like dns.example.com:53.',
  ping: 'Write the host name or IPv4 address, without a port.',
  websocket: 'Hosts without ws:// or wss:// will have wss:// added automatically.',
};

const COLUMN_HINTS: Record<CheckType, { required: string; relevant: string; tip?: string }> = {
  website: {
    required: 'url',
    relevant: 'name, expected_status_codes, check_frequency, response_contains_text, cache_control_no_cache',
  },
  rest_endpoint: {
    required: 'url',
    relevant: 'name, http_method, expected_status_codes, request_headers (JSON), request_body, response_json_path, response_expected_value',
  },
  redirect: {
    required: 'url, redirect_expected_target',
    relevant: 'name, redirect_match_mode (contains | exact), expected_status_codes',
    tip: 'Use match_mode "contains" with a unique slug to verify it survives the entire redirect chain (works through token-signed hops).',
  },
  tcp: { required: 'url (host:port)', relevant: 'name, check_frequency' },
  udp: { required: 'url (host:port)', relevant: 'name, check_frequency' },
  ping: { required: 'url (host, no port)', relevant: 'name, check_frequency' },
  websocket: { required: 'url (ws:// or wss://)', relevant: 'name, check_frequency' },
};

// Import in small client-side batches so the progress bar reflects real
// server-side progress. A single call for many checks runs a long sequential
// loop on the backend, leaving the bar frozen at 0% until it fully resolves.
const BULK_IMPORT_BATCH_SIZE = 10;

interface BulkImportModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
  plan: ImportPlan;
  /** Left out until the alert settings have loaded. */
  alerts?: ImportAlerts;
}

interface ImportResult {
  id?: string;
  url: string;
  name?: string;
  success: boolean;
  error?: string;
}

function downloadCSVTemplate(type: CheckType) {
  const blob = new Blob([TEMPLATE_BY_TYPE[type]], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bulk-import-${type}-template.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function BulkImportModal({ open, onOpenChange, onSuccess, plan, alerts }: BulkImportModalProps) {
  const [importType, setImportType] = useState<'urls' | 'csv' | 'uptimerobot'>('urls');
  const [content, setContent] = useState('');
  const [checkType, setCheckType] = useState<CheckType>('website');
  const [isImporting, setIsImporting] = useState(false);
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<ImportResult[]>([]);
  const [showResults, setShowResults] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleClose = useCallback(() => {
    if (!isImporting) {
      setContent('');
      setCheckType('website');
      setResults([]);
      setShowResults(false);
      setProgress(0);
      onOpenChange(false);
    }
  }, [isImporting, onOpenChange]);

  const csvDetectedInUrlsTab = importType === 'urls' && contentLooksLikeCSV(content);

  const template = useMemo(
    () => parseUptimeRobotTemplate(content, plan.minIntervalSeconds),
    [content, plan.minIntervalSeconds],
  );

  const parseContent = useCallback((): ParsedImport => {
    if (template) return template;
    // Auto-route to CSV parser when content clearly has a CSV header, even on
    // the URLs tab. Otherwise plain-text parsing treats `name,url` headers as
    // URLs and turns the URL itself into the check name.
    if (importType === 'csv' || contentLooksLikeCSV(content)) {
      return parseCSV(content, checkType);
    }
    return parsePlainText(content, checkType);
  }, [content, importType, checkType, template]);

  const handleFileUpload = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;
      setContent(text);
    };
    reader.readAsText(file);
    
    // Reset file input
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  const runImport = useCallback(async (items: AddWebsiteRequest[]) => {
    if (items.length === 0) return;

    setIsImporting(true);
    setShowResults(true);
    setProgress(0);
    setResults([]);

    // Split into batches so the bar advances per batch and results stream in,
    // instead of sitting at 0% until one large request resolves. Each call is
    // independent on the backend (stats + url-hash dedup are persisted per
    // call), so later batches correctly see what earlier batches added.
    const batches: AddWebsiteRequest[][] = [];
    for (let i = 0; i < items.length; i += BULK_IMPORT_BATCH_SIZE) {
      batches.push(items.slice(i, i + BULK_IMPORT_BATCH_SIZE));
    }

    const allResults: ImportResult[] = [];
    let anySucceeded = false;

    for (let b = 0; b < batches.length; b++) {
      const batch = batches[b];
      try {
        const result = await apiClient.bulkAddChecks(batch);

        if (result.success && result.data?.results) {
          for (const r of result.data.results) {
            allResults.push({ id: r.id, url: r.url, name: r.name, success: r.success, error: r.error });
            if (r.success) anySucceeded = true;
          }
        } else {
          // This batch failed as a whole - mark its items as failed but keep going
          for (const item of batch) {
            allResults.push({ url: item.url, name: item.name, success: false, error: result.error || 'Bulk import failed' });
          }
        }
      } catch (error) {
        for (const item of batch) {
          allResults.push({ url: item.url, name: item.name, success: false, error: error instanceof Error ? error.message : 'Unknown error' });
        }
      }

      // Stream partial results and advance the bar after each batch
      setResults([...allResults]);
      setProgress(((b + 1) / batches.length) * 100);
    }

    if (anySucceeded) {
      onSuccess();
    }

    setProgress(100);
    setIsImporting(false);
    return allResults.filter((r) => r.success).length;
  }, [onSuccess]);

  const importFromUptimeRobot = async (items: AddWebsiteRequest[]) => {
    const imported = await runImport(items);
    if (imported) trackEvent('monitors_imported', { from_tool: 'uptimerobot', imported });
  };

  const { checks: parsedItems, leftOut } = content ? parseContent() : { checks: [], leftOut: [] };
  const importedIds = results.flatMap(r => (r.success && r.id ? [r.id] : []));
  const successCount = results.filter(r => r.success).length;
  const failureCount = results.filter(r => !r.success).length;

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-[600px] max-h-[90vh] overflow-y-auto flex flex-col gap-4">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Upload className="w-5 h-5" />
            Bulk Import Checks
          </DialogTitle>
          <DialogDescription>
            Paste URLs, upload a CSV file, or move your monitors from UptimeRobot.
          </DialogDescription>
        </DialogHeader>

        {!showResults ? (
          <>
            {importType !== 'uptimerobot' && <div className="space-y-2">
              <Label>Check Type</Label>
              <Select value={checkType} onValueChange={(v) => setCheckType(v as CheckType)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CHECK_TYPE_OPTIONS.map(({ value, label, icon: Icon }) => (
                    <SelectItem key={value} value={value}>
                      <span className="flex items-center gap-2">
                        <Icon className="w-4 h-4" />
                        {label}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Applies to all imported rows. CSV rows can override per-row by including a <code className="font-mono">type</code> column.
              </p>
            </div>}

            <Tabs value={importType} onValueChange={(v) => setImportType(v as typeof importType)} className="flex flex-col">
              <TabsList className="w-fit">
                <TabsTrigger value="urls" className="cursor-pointer min-w-0 flex-auto px-2 sm:min-w-[5.5rem] sm:flex-none sm:px-3 touch-manipulation">
                  <FileText className="hidden size-4 sm:block flex-shrink-0" />
                  <span>URLs</span>
                </TabsTrigger>
                <TabsTrigger value="csv" className="cursor-pointer min-w-0 flex-auto px-2 sm:min-w-[5.5rem] sm:flex-none sm:px-3 touch-manipulation">
                  <Upload className="hidden size-4 sm:block flex-shrink-0" />
                  <span>CSV Upload</span>
                </TabsTrigger>
                <TabsTrigger value="uptimerobot" className="cursor-pointer min-w-0 flex-auto px-2 sm:min-w-[5.5rem] sm:flex-none sm:px-3 touch-manipulation">
                  <ArrowRightLeft className="hidden size-4 sm:block flex-shrink-0" />
                  <span>From UptimeRobot</span>
                </TabsTrigger>
              </TabsList>

              <TabsContent value="urls" className="mt-4 space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="urls-input">URLs (one per line)</Label>
                  <Textarea
                    id="urls-input"
                    placeholder={URL_PLACEHOLDERS[checkType]}
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                    className="field-sizing-fixed! h-[220px] resize-none font-mono text-sm"
                  />
                  {csvDetectedInUrlsTab ? (
                    <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs">
                      <AlertCircle className="size-4 flex-shrink-0 text-warning mt-0.5" />
                      <div className="space-y-1.5">
                        <p className="text-foreground">
                          Looks like CSV. We read it with column headers instead of one-URL-per-line.
                        </p>
                        <Button
                          variant="link"
                          size="sm"
                          className="h-auto p-0 text-xs"
                          onClick={() => setImportType('csv')}
                        >
                          Switch to CSV Upload tab
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      Enter one URL per line. Optionally add a name after a comma or tab.{' '}
                      {ADDRESS_HINTS[checkType]}
                      {checkType === 'redirect' && ' To set redirect targets per URL, switch to CSV Upload.'}
                    </p>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="csv" className="mt-4 space-y-3">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="csv-input">CSV Content</Label>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => downloadCSVTemplate(checkType)}
                      className="gap-1 h-7 text-xs"
                    >
                      <Download className="w-3 h-3" />
                      Download {CHECK_TYPE_OPTIONS.find(o => o.value === checkType)?.label} Template
                    </Button>
                  </div>
                  <div className="flex gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".csv,text/csv"
                      onChange={handleFileUpload}
                      className="hidden"
                      id="csv-file-input"
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => fileInputRef.current?.click()}
                      className="gap-2"
                    >
                      <Upload className="w-4 h-4" />
                      Choose File
                    </Button>
                  </div>
                  <Textarea
                    id="csv-input"
                    placeholder={CSV_PLACEHOLDERS[checkType]}
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                    className="field-sizing-fixed! h-[220px] resize-none font-mono text-sm"
                  />
                  <div className="rounded-md bg-muted p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground space-y-0.5">
                    <p><strong className="text-foreground">Required:</strong> {COLUMN_HINTS[checkType].required}</p>
                    <p><strong className="text-foreground">Optional:</strong> {COLUMN_HINTS[checkType].relevant}</p>
                  </div>
                  {COLUMN_HINTS[checkType].tip && (
                    <p className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">Tip:</span> {COLUMN_HINTS[checkType].tip}
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    First row is used as headers. Download the template to see every supported column.
                  </p>
                </div>
              </TabsContent>

              <TabsContent value="uptimerobot" className="mt-4">
                <UptimeRobotImport plan={plan} onImport={importFromUptimeRobot} onCancel={handleClose} />
              </TabsContent>
            </Tabs>

            {importType !== 'uptimerobot' && <>
            {template && (
              <p role="status" className="text-xs text-muted-foreground">
                This is UptimeRobot's upload template. The type and interval of each row are used, at the fastest your
                plan allows. Keyword rules and tags are not copied.
              </p>
            )}
            {parsedItems.length > 0 && (
              <div className="rounded-md bg-muted/50 p-3 text-sm">
                <p className="font-medium">{parsedItems.length} check{parsedItems.length !== 1 ? 's' : ''} detected</p>
                <ul className="mt-2 space-y-1 max-h-[100px] overflow-y-auto">
                  {parsedItems.slice(0, 5).map((item, i) => (
                    <li key={i} className="text-muted-foreground text-xs truncate">
                      {item.name} - {item.url}
                      {item.type && ` (${CHECK_TYPE_OPTIONS.find(o => o.value === item.type)?.label || item.type})`}
                      {item.httpMethod && item.httpMethod !== 'GET' && ` [${item.httpMethod}]`}
                      {item.redirectValidation?.expectedTarget && ` → ${item.redirectValidation.expectedTarget}`}
                    </li>
                  ))}
                  {parsedItems.length > 5 && (
                    <li className="text-muted-foreground text-xs">
                      ...and {parsedItems.length - 5} more
                    </li>
                  )}
                </ul>
              </div>
            )}
            {leftOut.length > 0 && (
              <div className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs">
                <p className="font-medium">
                  {leftOut.length} row{leftOut.length !== 1 ? 's' : ''} can't be imported
                </p>
                <ul className="mt-2 space-y-1 max-h-[100px] overflow-y-auto">
                  {leftOut.map((row, i) => (
                    <li key={i} className="break-words">{row.address}: {row.reason}</li>
                  ))}
                </ul>
              </div>
            )}

            <DialogFooter>
              <Button variant="outline" onClick={handleClose} disabled={isImporting}>
                Cancel
              </Button>
              <Button
                onClick={() => { void runImport(parsedItems); }}
                disabled={parsedItems.length === 0 || isImporting}
                className="gap-2"
              >
                <Upload className="w-4 h-4" />
                Import {parsedItems.length > 0 ? `${parsedItems.length} Check${parsedItems.length !== 1 ? 's' : ''}` : 'Checks'}
              </Button>
            </DialogFooter>
            </>}
          </>
        ) : (
          <>
            <div className="space-y-4">
              {isImporting && (
                <div className="space-y-2">
                  <div className="flex justify-between text-sm">
                    <span>Importing checks...</span>
                    <span>{Math.round(progress)}%</span>
                  </div>
                  <Progress value={progress} />
                </div>
              )}

              {!isImporting && (
                <div className="flex items-center gap-4 p-4 rounded-md bg-muted/50">
                  {failureCount === 0 ? (
                    <CheckCircle2 className="w-8 h-8 text-success" />
                  ) : successCount === 0 ? (
                    <XCircle className="w-8 h-8 text-destructive" />
                  ) : (
                    <AlertCircle className="w-8 h-8 text-warning" />
                  )}
                  <div>
                    <p className="font-medium">
                      {failureCount === 0
                        ? 'All checks imported successfully!'
                        : successCount === 0
                        ? 'Import failed'
                        : 'Import completed with some errors'}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {successCount} succeeded, {failureCount} failed
                    </p>
                  </div>
                </div>
              )}

              {!isImporting && alerts && importedIds.length > 0 && (
                <ImportedAlerts checkIds={importedIds} alerts={alerts} />
              )}

              <div className="max-h-[300px] overflow-y-auto space-y-2">
                {results.map((result, i) => (
                  <div
                    key={i}
                    className={`flex items-start gap-2 p-2 rounded-md text-sm ${
                      result.success ? 'bg-success/10' : 'bg-destructive/10'
                    }`}
                  >
                    {result.success ? (
                      <CheckCircle2 className="w-4 h-4 text-success mt-0.5 flex-shrink-0" />
                    ) : (
                      <XCircle className="w-4 h-4 text-destructive mt-0.5 flex-shrink-0" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="font-medium truncate">{result.name || result.url}</p>
                      {result.error && (
                        <p className="text-xs text-destructive truncate">{result.error}</p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <DialogFooter>
              {!isImporting && (
                <>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setShowResults(false);
                      setResults([]);
                      setProgress(0);
                    }}
                  >
                    Import More
                  </Button>
                  <Button onClick={handleClose}>Done</Button>
                </>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default BulkImportModal;
