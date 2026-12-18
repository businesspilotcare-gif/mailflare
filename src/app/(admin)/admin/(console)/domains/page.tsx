"use client";

import toast from "react-hot-toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { List } from "@/components/ui/list";
import { CheckCircle2, LoaderCircle, Plus } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import type { DnsAuthRecord, DnsStatusSummary, Domain, DomainDnsCache, DomainDnsView, DomainPreflight } from "./types";
import DomainItemCard from "./DomainItemCard";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { checkDomain } from "./utils";
import { normalizeDomainHostname } from "@/lib/domains/hostname";

export default function DomainsPage() {
  const qc = useQueryClient();
  const [hostname, setHostname] = useState("");
  // Self-hosted installs without Cloudflare credentials manage DNS by hand.
  const { data: me } = useQuery({
    queryKey: ["me"],
    queryFn: async () =>
      (await (await authFetch("/api/auth/me")).json()) as {
        managesDns?: boolean;
        saasMode?: boolean;
      },
  });
  const managesDns = me?.managesDns ?? false;
  const saasMode = me?.saasMode ?? false;
  const [domainCheck, setDomainCheck] = useState<DomainPreflight | null>(null);
  const [domainChecking, setDomainChecking] = useState(false);
  const [enableSending, setEnableSending] = useState(false);
  const [domainCheckError, setDomainCheckError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [setupRecord, setSetupRecord] = useState<DnsAuthRecord | null>(null);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);
  const [expandedDomainId, setExpandedDomainId] = useState<string | null>(null);
  const expandedIdRef = useRef<string | null>(null);
  const [dnsLoading, setDnsLoading] = useState(false);
  const [dnsError, setDnsError] = useState<string | null>(null);
  const [dnsViews, setDnsViews] = useState<DomainDnsCache>({});

  const { data, isLoading } = useQuery({
    queryKey: ["domains"],
    queryFn: async () => {
      const res = await authFetch("/api/domains?includeDns=true");
      return (await res.json()) as {
        domains: Domain[];
        dns: Record<string, DnsStatusSummary>;
      };
    },
  });

  const create = useMutation({
    mutationFn: async () => {
      const normalized = normalizeDomainHostname(hostname);
      let sendingRequested = enableSending;
      let checkedDomain = domainCheck;
      if (checkedDomain?.hostname !== normalized) {
        const result = await checkDomain(normalized);
        if (!result.ok || !result.domain) {
          throw new Error(result.error ?? "Domain check failed");
        }
        checkedDomain = result.domain;
        setDomainCheck(result.domain);
        setDomainCheckError(null);
      }
      const isManual = checkedDomain?.mode === "manual" || checkedDomain?.zone.id === "manual";
      if (isManual || !managesDns) {
        sendingRequested = true;
        setEnableSending(true);
      }

      const res = await authFetch("/api/domains", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: normalized,
          enableRouting: true,
          enableSending: sendingRequested,
        }),
      });
      const json = (await res.json()) as {
        error?: string;
        verification?: { name: string; content: string };
        automation?: { status: "configured" | "manual"; reason?: string };
      };
      if (!res.ok) throw new Error(json.error ?? "Failed");
      return json;
    },
    onSuccess: (result) => {
      // Domains in our own Cloudflare account are set up automatically; say so, or why not.
      if (result.automation?.status === "configured") {
        toast.success("Email routing, sending and DMARC were set up automatically in Cloudflare.");
      } else if (result.automation?.reason) {
        toast(result.automation.reason, { duration: 12000 });
      }
      setHostname("");
      setDomainCheck(null);
      setEnableSending(false);
      setDomainCheckError(null);
      setCreateOpen(false);
      qc.invalidateQueries({ queryKey: ["domains"] });
    },
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const res = await authFetch(`/api/domains/${id}`, { method: "DELETE" });
      const json = (await res.json().catch(() => ({}))) as {
        error?: unknown;
        cloudflare?: { undone: string[]; failed: string[] };
      };
      if (!res.ok) {
        throw new Error(typeof json.error === "string" ? json.error : "Failed to remove domain");
      }
      return json;
    },
    onSuccess: (result) => {
      // Domains set up automatically in our Cloudflare account have those changes undone.
      const cloudflare = result?.cloudflare;
      if (cloudflare?.failed.length) {
        toast.error(`Domain removed, but some Cloudflare settings could not be undone: ${cloudflare.failed.join("; ")}`, { duration: 15000 });
      } else if (cloudflare?.undone.length) {
        toast.success(`Domain removed. Cloudflare: ${cloudflare.undone.join(", ")}.`);
      }
      qc.invalidateQueries({ queryKey: ["domains"] });
    },
  });

  const loadDns = async (id: string) => {
    const res = await authFetch(`/api/domains/${id}/dns`);
    const json = (await res.json()) as {
      domain?: Domain;
      dns?: DomainDnsView;
      error?: string;
    };
    if (!res.ok || !json.domain || !json.dns) {
      throw new Error(json.error ?? "Failed to load DNS");
    }
    const loadedView = { domain: json.domain, dns: json.dns };
    setDnsViews((current) => ({ ...current, [id]: loadedView }));
    if (expandedIdRef.current === id) setSetupMessage(null);
  };

  const toggleDns = async (id: string) => {
    if (expandedDomainId === id) {
      expandedIdRef.current = null;
      setExpandedDomainId(null);
      setSetupMessage(null);
      setDnsLoading(false);
      setDnsError(null);
      return;
    }
    // Expand immediately and show a skeleton while the audit is fetched, rather
    // than leaving the card unchanged until the request resolves.
    expandedIdRef.current = id;
    setExpandedDomainId(id);
    setSetupMessage(null);
    setDnsError(null);
    const cached = dnsViews[id];
    const needsOwnershipReload =
      cached &&
      cached.domain.zoneId === "manual" &&
      cached.domain.status === "pending" &&
      !cached.dns.ownershipTxt;
    if (cached && !needsOwnershipReload) {
      setDnsLoading(false);
      return;
    }
    setDnsLoading(true);
    try {
      await loadDns(id);
    } catch (error) {
      if (expandedIdRef.current === id) {
        setDnsError(error instanceof Error ? error.message : "Failed to load DNS");
      }
    } finally {
      if (expandedIdRef.current === id) setDnsLoading(false);
    }
  };

  const verifyOwnership = async (id: string) => {
    setSetupMessage(null);
    try {
      const res = await authFetch(`/api/domains/${id}/verify`, { method: "POST" });
      const json = (await res.json()) as {
        error?: string;
        verified?: boolean;
        expected?: { type?: string; name: string; content: string };
      };
      if (!res.ok) throw new Error(json.error ?? "Verification failed");
      if (!json.verified) {
        if (json.expected) {
          setDnsViews((current) => {
            const view = current[id];
            if (!view) return current;
            return {
              ...current,
              [id]: {
                ...view,
                dns: { ...view.dns, ownershipTxt: json.expected },
              },
            };
          });
          setSetupMessage(
            "TXT not found yet. Publish the ownership record above (Name _mailflare-verify), wait a minute, then Verify again.",
          );
        } else {
          setSetupMessage("TXT record not found yet. DNS can take a few minutes.");
        }
        return;
      }
      await loadDns(id);
      qc.invalidateQueries({ queryKey: ["domains"] });
    } catch (error) {
      setSetupMessage(error instanceof Error ? error.message : "Verification failed");
    }
  };

  const setupDns = async (record: DnsAuthRecord) => {
    if (!expandedDomainId) return;
    const dnsView = dnsViews[expandedDomainId];
    if (!dnsView) return;
    setSetupRecord(record);
    setSetupMessage(null);
    try {
      const res = await authFetch(`/api/domains/${dnsView.domain.id}/dns/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ record }),
      });
      const json = (await res.json()) as {
        domain?: Domain;
        dns?: DomainDnsView;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? "Failed to set up DNS record");
      if (json.domain && json.dns) {
        const updatedView = { domain: json.domain, dns: json.dns };
        setDnsViews((current) => ({
          ...current,
          [dnsView.domain.id]: updatedView,
        }));
      } else await loadDns(dnsView.domain.id);
      qc.invalidateQueries({ queryKey: ["domains"] });
    } catch (error) {
      setSetupMessage(error instanceof Error ? error.message : "Failed to set up DNS record");
    } finally {
      setSetupRecord(null);
    }
  };

  const inspectDomain = async () => {
    const normalized = normalizeDomainHostname(hostname);
    if (normalized.length < 3 || domainCheck?.hostname === normalized) return;

    setDomainChecking(true);
    setDomainCheckError(null);
    const result = await checkDomain(normalized);
    setDomainChecking(false);
    if (!result.ok || !result.domain) {
      setDomainCheck(null);
      setEnableSending(false);
      setDomainCheckError(result.error ?? "Domain check failed");
      return;
    }

    setDomainCheck(result.domain);
    setEnableSending(true);
    setDomainCheckError(null);
  };

  const isManualDomain =
    domainCheck?.mode === "manual" || domainCheck?.zone.id === "manual";

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--foreground)]">Domains</h1>
          <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-[var(--muted-foreground)]">
            {saasMode
              ? "Add customer domains. Each domain uses TXT ownership verification and a manual DNS checklist for MX, SPF and DMARC."
              : "Add the domains this server receives mail for. Open DNS on a domain to see the MX, SPF and DMARC records to create."}
          </p>
        </div>
        <Dialog open={createOpen} onOpenChange={setCreateOpen}>
          <DialogTrigger asChild>
            <Button className="w-full sm:w-auto">
              <Plus className="h-4 w-4" />
              New domain
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add domain</DialogTitle>
              <DialogDescription>
                {saasMode
                  ? "Enter a hostname. You will get a TXT ownership record and MX/SPF/DMARC values to publish at your DNS provider."
                  : "Enter a hostname. After adding it, open DNS to see the MX, SPF and DMARC records to create."}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="hostname">Hostname</Label>
                <Input
                  id="hostname"
                  value={hostname}
                  placeholder="example.com"
                  onChange={(e) => {
                    setHostname(e.target.value);
                    const cleaned = normalizeDomainHostname(e.target.value);
                    if (domainCheck?.hostname !== cleaned) {
                      setDomainCheck(null);
                      setEnableSending(false);
                      setDomainCheckError(null);
                    }
                  }}
                  onBlur={() => {
                    const cleaned = normalizeDomainHostname(hostname);
                    if (cleaned && cleaned !== hostname) setHostname(cleaned);
                    void inspectDomain();
                  }}
                />
                <p className="text-xs text-[var(--muted-foreground)]">Use example.com — not https://example.com/</p>
              </div>
              {managesDns && !isManualDomain && (
                <div className="flex items-center justify-between gap-4 rounded-xl bg-[var(--muted)] px-4 py-3">
                  <div>
                    <Label htmlFor="enable-sending">Enable sending</Label>
                    <p className="mt-1 text-xs leading-5 text-[var(--muted-foreground)]">
                      {domainChecking
                        ? "Checking domain..."
                        : domainCheck
                          ? enableSending
                            ? "Required to send email."
                            : "Receive-only mode."
                          : "Enter the domain and leave the field to verify it."}
                    </p>
                  </div>
                  {domainChecking ? (
                    <LoaderCircle className="h-4 w-4 animate-spin text-[var(--muted-foreground)]" />
                  ) : (
                    <Switch
                      id="enable-sending"
                      checked={enableSending}
                      onCheckedChange={setEnableSending}
                      disabled={!domainCheck}
                    />
                  )}
                </div>
              )}
              {managesDns && domainCheck && !isManualDomain && (
                <div className="flex items-center gap-3 rounded-xl bg-[var(--success)]/10 px-4 py-3 text-sm text-[var(--success)]">
                  <CheckCircle2 className="h-4 w-4" />
                  Domain ready as {domainCheck.zone.name}
                </div>
              )}
              {domainCheck && isManualDomain && (
                <div className="rounded-xl border border-[var(--border)] bg-[var(--muted)] px-4 py-3 text-sm text-[var(--foreground)]">
                  {saasMode
                    ? "After adding, publish the TXT ownership record plus MX/SPF/DMARC at your DNS provider."
                    : "After adding, open DNS on the domain for the MX, SPF and DMARC records to create."}
                </div>
              )}
              {domainCheckError && (
                <p className="rounded-xl bg-[var(--destructive)]/10 px-4 py-3 text-sm text-[var(--destructive)]">
                  {domainCheckError}
                </p>
              )}
              {create.isError && (
                <div className="space-y-3 rounded-xl bg-[var(--destructive)]/10 px-4 py-3 text-sm text-[var(--destructive)]">
                  <p>{(create.error as Error).message}</p>
                </div>
              )}
              <Button
                onClick={() => create.mutate()}
                disabled={!hostname || domainChecking || create.isPending}
              >
                {create.isPending ? "Adding..." : "Add domain"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
      <section className="space-y-3">
        {/* <div className="flex items-center justify-between">
					<span className="text-sm text-[var(--muted-foreground)]">{(data?.domains ?? []).length} total</span>
				</div> */}
        {isLoading && (
          <SectionRowSkeleton />
        )}
        {!isLoading && (data?.domains ?? []).length === 0 && (
          <p className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-5 py-8 text-center text-sm text-[var(--muted-foreground)]">
            No domains yet — add one to get started.
          </p>
        )}
        <List>
          {(data?.domains ?? []).map((d) => {
            const dns = data?.dns?.[d.id];
            return (
              <DomainItemCard
                key={d.id}
                dns={dns}
                dnsDetails={dnsViews[d.id]?.dns}
                dnsLoading={expandedDomainId === d.id && dnsLoading}
                dnsError={expandedDomainId === d.id ? dnsError : null}
                expanded={expandedDomainId === d.id}
                onToggleDns={toggleDns}
                onSetup={setupDns}
                onVerify={verifyOwnership}
                setupRecord={setupRecord}
                setupMessage={setupMessage}
                item={d}
                remove={remove}
              />
            );
          })}
        </List>
      </section>
    </div>
  );
}
