import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import Decimal from "decimal.js";
import { Pencil } from "lucide-react";
import { DestinationBadge, StatutBadge, StatutTotalBadge } from "@/components/statut-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { calculerCommande, groupesColis } from "@/lib/calculs";
import { getCommande } from "@/lib/commandes";
import {
  formatCNY,
  formatDate,
  formatDevise,
  formatMGA,
  formatNombre,
  formatTaux,
  joursDepuis,
  toInputDate,
} from "@/lib/format";
import { STATUT_LABELS, statutSuivant } from "@/lib/statuts";
import { getTauxActuels } from "@/lib/taux";
import { MODE_FRAIS_LABELS } from "@/lib/modes-frais";
import { ActionsCommande } from "./actions-commande";
import { ColisCommande } from "./colis-commande";
import { BarreSelectionArticles, CaseArticle, SelectionArticles } from "./selection-articles";
import { StatutArticle } from "./statut-article";

export async function generateMetadata({ params }: PageProps<"/commandes/[id]">): Promise<Metadata> {
  const { id } = await params;
  const c = await getCommande(id);
  return { title: c ? `Commande ${c.application.nom}` : "Commande" };
}

export default async function CommandePage({ params }: PageProps<"/commandes/[id]">) {
  const { id } = await params;
  const [c, taux] = await Promise.all([getCommande(id), getTauxActuels()]);
  if (!c) notFound();

  const calcul = calculerCommande({ ...c, articles: c.articles }, taux ?? undefined);
  const enCours = c.statut !== "RECUPEREE" && c.statut !== "ANNULEE";
  const cheminFraisDevise = c.deviseTransitaire !== "MGA";
  const aVendre = c.articles.some((a) => a.destination !== "PERSONNEL");
  const parColis = c.modeFraisTransitaire === "COLIS";
  const articlesActifs = c.articles.filter((a) => a.statut !== "ANNULEE");
  // Un frais par colis principal, qui couvre les colis regroupés avec lui
  // fraisArticles : somme des frais transitaire de ses articles, retenue à défaut de frais saisis
  const groupes = groupesColis(c.colis).map((g) => ({
    ...g,
    libelle: g.codes.join(" + "),
    fraisArticles: calcul.repartitionTransitaire.colis[g.principal.codeSuivi]?.fraisArticles ?? null,
  }));
  const fraisArticlesCommande = calcul.repartitionTransitaire.commande.fraisArticles;
  const poidsColis = groupes.reduce(
    (acc, { principal: x }) => (x.poidsKg ? acc.add(x.poidsKg.toString()) : acc),
    new Decimal(0),
  );
  const tauxDevise =
    c.tauxDeviseTransitaireMga?.toString() ?? (c.deviseTransitaire === "USD" ? taux?.USD ?? "" : "");

  return (
    <div className="space-y-4">
      {/* En-tête */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold">{c.application.nom}</h1>
            <StatutBadge statut={c.statut} />
          </div>
          {c.codeSuivi && <p className="font-mono text-sm">{c.codeSuivi}</p>}
          <p className="text-sm text-muted-foreground">
            Commandée le {formatDate(c.dateCommande)}
            {enCours && ` · il y a ${joursDepuis(c.dateCommande)} j`}
            {c.dateRecuperation && ` · récupérée le ${formatDate(c.dateRecuperation)}`}
          </p>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link href={`/commandes/${c.id}/modifier`}>
            <Pencil /> Modifier
          </Link>
        </Button>
      </div>

      <ActionsCommande
        commandeId={c.id}
        statut={c.statut}
        statutSuivant={statutSuivant(c.statut)}
        aujourdhui={toInputDate(new Date())}
        recuperation={{
          parColis,
          fraisTransitaireReel:
            (c.fraisTransitaireReel ?? c.fraisTransitaireEstime ?? fraisArticlesCommande)?.toString() ?? "",
          colis: groupes.map(({ principal: x, libelle, fraisArticles }) => ({
            id: x.id,
            codeSuivi: libelle,
            fraisReel: (x.fraisReel ?? x.fraisEstime ?? fraisArticles)?.toString() ?? "",
          })),
          deviseTransitaire: c.deviseTransitaire,
          tauxDeviseTransitaireMga: tauxDevise,
          poidsKg: c.poidsKg?.toString() ?? "",
        }}
      />

      <div className="grid gap-4 lg:grid-cols-[1fr_340px] lg:items-start">
        <div className="space-y-4">
          {/* Coûts */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center justify-between gap-2">
                Coût <StatutTotalBadge statut={calcul.statutTotal} />
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <Ligne label="Articles" valeur={formatCNY(c.montantArticlesCny)} />
              <Ligne label="Frais application" valeur={formatCNY(c.fraisAppCny)} />
              <Ligne label="Livraison Chine" valeur={formatCNY(c.fraisLivraisonCny)} />
              <Separator />
              <Ligne label="Sous-total" valeur={formatCNY(calcul.sousTotalCny)} fort />
              <Ligne
                label={`Sous-total en Ar (taux figé ${formatTaux(c.tauxCnyMga)})`}
                valeur={formatMGA(calcul.sousTotalMga)}
              />
              <Separator />
              {parColis ? (
                groupes.map(({ principal: x, libelle, fraisArticles }) => (
                  <Ligne
                    key={x.id}
                    label={`Colis ${libelle}${
                      x.fraisReel ? "" : x.fraisEstime ? " (estimé)" : fraisArticles ? " (d'après les articles)" : ""
                    }`}
                    valeur={formatDevise(x.fraisReel ?? x.fraisEstime ?? fraisArticles, c.deviseTransitaire, "inconnus")}
                  />
                ))
              ) : (
                <>
                  <Ligne
                    label={
                      !c.fraisTransitaireEstime && fraisArticlesCommande
                        ? "Frais transitaire (d'après les articles)"
                        : "Frais transitaire estimés"
                    }
                    valeur={formatDevise(c.fraisTransitaireEstime ?? fraisArticlesCommande, c.deviseTransitaire, "inconnus")}
                  />
                  <Ligne
                    label="Frais transitaire réels"
                    valeur={formatDevise(c.fraisTransitaireReel, c.deviseTransitaire, "non saisis")}
                  />
                </>
              )}
              {cheminFraisDevise && calcul.tauxTransitaireUtilise && (
                <Ligne
                  label={`Taux ${c.deviseTransitaire} → Ar`}
                  valeur={formatTaux(calcul.tauxTransitaireUtilise)}
                />
              )}
              <Ligne
                label="Frais transitaire retenus"
                valeur={calcul.fraisTransitaireMga ? formatMGA(calcul.fraisTransitaireMga) : "—"}
              />
              <Separator />
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium">
                  Coût total {calcul.statutTotal === "DEFINITIF" ? "définitif" : "estimé"}
                </span>
                <span className="text-xl font-semibold tabular-nums">{formatMGA(calcul.coutTotalMga)}</span>
              </div>
              {calcul.statutTotal === "INCOMPLET" && (
                <p className="text-xs text-muted-foreground">
                  {parColis
                    ? "Les frais de certains colis (ou d'articles encore sans code de suivi) ne sont pas encore connus et ne sont pas inclus."
                    : "Les frais du transitaire ne sont pas encore connus et ne sont pas inclus."}
                </p>
              )}
            </CardContent>
          </Card>

          {/* Vente */}
          {aVendre && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center justify-between gap-2">
                  Vente <StatutTotalBadge statut={calcul.statutTotal} />
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {calcul.ventes.clientsMga.gt(0) && (
                  <Ligne label="À facturer aux clients" valeur={formatMGA(calcul.ventes.clientsMga)} />
                )}
                {calcul.ventes.stockMga.gt(0) && (
                  <Ligne label="Stock à vendre" valeur={formatMGA(calcul.ventes.stockMga)} />
                )}
                {calcul.ventes.personnelMga.gt(0) && (
                  <Ligne label="Pour moi (coût, sans gain)" valeur={formatMGA(calcul.ventes.personnelMga)} />
                )}
                <Separator />
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-medium">Gain prévu</span>
                  <span className="text-xl font-semibold text-green-700 tabular-nums dark:text-green-400">
                    {formatMGA(calcul.ventes.margeMga)}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Prix client = prix en 元 × taux de vente + sa part des frais au prix coûtant. Gain = prix en 元 ×
                  (taux de vente − taux réel {formatTaux(c.tauxCnyMga)}), avec au moins le gain minimum par unité.
                  {calcul.statutTotal !== "DEFINITIF" &&
                    " Les prix changeront quand les frais réels du transitaire seront saisis."}
                </p>
              </CardContent>
            </Card>
          )}

          {parColis && (
            <ColisCommande
              commandeId={c.id}
              colis={groupes.map(({ principal: x, codes, fraisArticles }) => {
                const articles = c.articles.filter((a) => a.codeSuivi && codes.includes(a.codeSuivi));
                return {
                  id: x.id,
                  codeSuivi: x.codeSuivi,
                  codesRegroupes: codes.slice(1),
                  poidsKg: x.poidsKg?.toString() ?? "",
                  fraisArticles: fraisArticles?.toString() ?? "",
                  fraisEstime: x.fraisEstime?.toString() ?? "",
                  fraisReel: x.fraisReel?.toString() ?? "",
                  articles: articles.map((a) => a.nom),
                  aRecuperer: articles.some((a) => a.statut !== "RECUPEREE" && a.statut !== "ANNULEE"),
                  base: calcul.repartitionTransitaire.colis[x.codeSuivi]?.base ?? null,
                };
              })}
              nbHorsColis={articlesActifs.filter((a) => !a.codeSuivi).length}
              devise={c.deviseTransitaire}
              tauxDevise={tauxDevise}
              aujourdhui={toInputDate(new Date())}
            />
          )}

          {/* Articles */}
          <SelectionArticles
            commandeId={c.id}
            articleIds={c.articles.map((a) => a.id)}
            tauxCnyMga={c.tauxCnyMga.toString()}
          >
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center justify-between gap-2">
                  Articles ({c.articles.length}) <BarreSelectionArticles />
                </CardTitle>
              </CardHeader>
              <CardContent className="divide-y">
                {c.articles.length === 0 && (
                  <p className="text-sm text-muted-foreground">Aucun article détaillé.</p>
                )}
                {c.articles.map((a, i) => {
                  const cout = calcul.coutsArticles[i];
                  return (
                    <div key={a.id} className="flex gap-3 py-3 first:pt-0 last:pb-0">
                      <CaseArticle articleId={a.id} nom={a.nom} />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-start justify-between gap-2">
                          <p className="font-medium">{a.nom}</p>
                          <span className="shrink-0 text-sm tabular-nums">{formatCNY(cout.totalLigneCny)}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <StatutArticle articleId={a.id} statut={a.statut} />
                          <DestinationBadge destination={a.destination} />
                          {a.client && <span className="text-sm font-medium">{a.client.nom}</span>}
                          <span className="font-mono text-xs">
                            {a.codeSuivi ?? <span className="text-muted-foreground">Sans code de suivi</span>}
                          </span>
                        </div>
                        <p className="text-sm text-muted-foreground">
                          {a.quantite} × {formatCNY(a.prixUnitaireCny)} = {formatMGA(cout.totalLigneMga)}
                          {a.fraisTransitaire &&
                            ` · transitaire ${formatDevise(a.fraisTransitaire, c.deviseTransitaire)}`}
                        </p>
                        <p className="text-sm">
                          Coût de revient :{" "}
                          <span className="font-medium tabular-nums">{formatMGA(cout.coutRevientUnitaireMga)}</span>
                          <span className="text-muted-foreground"> / unité</span>
                          {a.quantite > 1 && (
                            <span className="text-muted-foreground"> · {formatMGA(cout.coutRevientLigneMga)} au total</span>
                          )}
                        </p>
                        {cout.prixVenteLigneMga && a.tauxVenteCnyMga && (
                          <p className="text-sm">
                            {a.destination === "CLIENT" ? "Prix client" : "Prix de vente"} :{" "}
                            <span className="font-medium tabular-nums">{formatMGA(cout.prixVenteUnitaireMga)}</span>
                            <span className="text-muted-foreground"> / unité</span>
                            {a.quantite > 1 && (
                              <span className="text-muted-foreground"> · {formatMGA(cout.prixVenteLigneMga)} au total</span>
                            )}
                            <span className="text-muted-foreground">
                              {" "}
                              · à {formatTaux(a.tauxVenteCnyMga)} · gain{" "}
                            </span>
                            <span className="text-green-700 tabular-nums dark:text-green-400">
                              {formatMGA(cout.margeLigneMga)}
                            </span>
                            {cout.gainMinimumApplique && a.gainMinimumMga && (
                              <span className="text-muted-foreground">
                                {" "}
                                (minimum {formatMGA(a.gainMinimumMga)} / unité)
                              </span>
                            )}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
                {c.articles.length > 0 && (
                  <p className="pt-3 text-xs text-muted-foreground">
                    Le statut de la commande suit l&apos;article le moins avancé.{" "}
                    Frais d&apos;application et de livraison répartis au prorata de la valeur de chaque article ;{" "}
                    {parColis
                      ? "frais de chaque colis (ou colis regroupés) répartis entre ses articles"
                      : "frais transitaire répartis entre tous les articles"}{" "}
                    selon le frais transitaire de chacun s&apos;ils en ont tous un, sinon au prorata de la valeur.
                  </p>
                )}
              </CardContent>
            </Card>
          </SelectionArticles>
        </div>

        <div className="space-y-4">
          {/* Infos */}
          <Card>
            <CardHeader>
              <CardTitle>Informations</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <Ligne label="Transitaire" valeur={c.transitaire?.nom ?? "—"} />
              <Ligne label="Frais transitaire" valeur={MODE_FRAIS_LABELS[c.modeFraisTransitaire]} />
              {parColis ? (
                <Ligne label="Poids des colis" valeur={poidsColis.gt(0) ? `${formatNombre(poidsColis)} kg` : "—"} />
              ) : (
                <>
                  <Ligne label="Poids" valeur={c.poidsKg ? `${formatNombre(c.poidsKg)} kg` : "—"} />
                  <Ligne label="Volume" valeur={c.volumeM3 ? `${formatNombre(c.volumeM3, 4)} m³` : "—"} />
                </>
              )}
              {c.notes && (
                <>
                  <Separator />
                  <p className="whitespace-pre-wrap text-muted-foreground">{c.notes}</p>
                </>
              )}
            </CardContent>
          </Card>

          {/* Timeline */}
          <Card>
            <CardHeader>
              <CardTitle>Historique</CardTitle>
            </CardHeader>
            <CardContent>
              <ol className="relative space-y-4 border-l pl-5">
                {c.historique.map((h, i) => (
                  <li key={h.id} className="relative">
                    <span
                      className={`absolute top-1 -left-[25px] size-2.5 rounded-full ring-4 ring-background ${
                        i === 0 ? "bg-primary" : "bg-muted-foreground/40"
                      }`}
                    />
                    <p className="text-sm font-medium">{STATUT_LABELS[h.statut]}</p>
                    <p className="text-xs text-muted-foreground">{formatDate(h.date)}</p>
                    {h.note && <p className="mt-0.5 text-sm text-muted-foreground">{h.note}</p>}
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

function Ligne({ label, valeur, fort }: { label: string; valeur: string; fort?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className={`text-right tabular-nums ${fort ? "font-medium" : ""}`}>{valeur}</span>
    </div>
  );
}
