// Calculs financiers d'une commande. Module pur (sans accès base), utilisé
// côté serveur et côté client (calcul en direct dans le formulaire).
// Toutes les opérations passent par decimal.js : jamais de float.

import Decimal from "decimal.js";

export type DecimalLike = Decimal.Value | { toString(): string } | null | undefined;
export type DeviseCode = "MGA" | "USD" | "CNY";
export type FraisTypeCode = "POURCENTAGE" | "FIXE";
export type DestinationCode = "CLIENT" | "STOCK" | "PERSONNEL";
export type ModeFraisCode = "COMMANDE" | "COLIS";

/** Convertit une valeur (string, number, Prisma.Decimal…) en Decimal, ou null si vide. */
export function dec(value: DecimalLike): Decimal | null {
  if (value === null || value === undefined) return null;
  const str = typeof value === "object" ? value.toString() : String(value);
  if (str.trim() === "") return null;
  try {
    const d = new Decimal(str.replace(/[\s  ]/g, "").replace(",", "."));
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

function dec0(value: DecimalLike): Decimal {
  return dec(value) ?? new Decimal(0);
}

export function arrondi2(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export type ArticleCalcul = { quantite: DecimalLike; prixUnitaireCny: DecimalLike };

export function totalLigneCny(article: ArticleCalcul): Decimal {
  return dec0(article.quantite).mul(dec0(article.prixUnitaireCny));
}

export function montantArticlesCny(articles: ArticleCalcul[]): Decimal {
  return articles.reduce((acc, a) => acc.add(totalLigneCny(a)), new Decimal(0));
}

export type BaseRepartitionColis = "POIDS" | "ESTIME" | "EGAL";

/** Base de répartition d'un frais entre des articles */
export type BaseRepartition = "FRAIS_ARTICLES" | "VALEUR" | "QUANTITE";

export type ArticleRepartition = ArticleCalcul & { fraisTransitaire?: DecimalLike; statut?: string };

/**
 * Frais transitaire des articles (montant de la ligne, toutes quantités), si chaque article non annulé en a
 * un et que leur somme est positive ; un article annulé ne voyage pas et n'en a pas. Sinon null.
 */
export function fraisTransitaireArticles(
  articles: ArticleRepartition[],
): { parArticle: Decimal[]; total: Decimal } | null {
  const actifs = articles.filter((a) => a.statut !== "ANNULEE");
  if (actifs.length === 0 || !actifs.every((a) => dec(a.fraisTransitaire) !== null)) return null;
  const parArticle = articles.map((a) =>
    a.statut === "ANNULEE" ? new Decimal(0) : dec0(a.fraisTransitaire),
  );
  const total = parArticle.reduce((acc, f) => acc.add(f), new Decimal(0));
  return total.gt(0) ? { parArticle, total } : null;
}

/**
 * Coefficients de répartition d'un frais entre des articles. `transitaire` : selon le frais transitaire de
 * chaque article s'ils en ont tous un (voir fraisTransitaireArticles). Sinon au prorata de la valeur de
 * la ligne, ou de la quantité si la valeur est nulle.
 */
export function coefsRepartition(
  articles: ArticleRepartition[],
  transitaire = false,
): { coefs: Decimal[]; base: BaseRepartition } {
  const frais = transitaire ? fraisTransitaireArticles(articles) : null;
  if (frais) return { coefs: frais.parArticle, base: "FRAIS_ARTICLES" };
  const valeurs = articles.map(totalLigneCny);
  if (valeurs.some((v) => v.gt(0))) return { coefs: valeurs, base: "VALEUR" };
  return { coefs: articles.map((a) => dec0(a.quantite)), base: "QUANTITE" };
}

/**
 * Part d'un groupe d'articles (pris dans `tous`) dans un frais réparti entre `tous`, selon la règle de
 * calculerCommande (voir coefsRepartition ; `transitaire` pour les frais transitaire).
 */
export function partDesArticles<T extends ArticleRepartition>(tous: T[], groupe: T[], transitaire = false): Decimal {
  const { coefs } = coefsRepartition(tous, transitaire);
  const somme = coefs.reduce((acc, c) => acc.add(c), new Decimal(0));
  if (!somme.gt(0)) return new Decimal(0);
  const dans = new Set(groupe);
  return coefs.reduce((acc, c, i) => (dans.has(tous[i]) ? acc.add(c) : acc), new Decimal(0)).div(somme);
}

export type ColisRegroupable = { codeSuivi: string; regroupeAvec?: string | null };

/**
 * Colis qui portent des frais, avec les codes qu'ils couvrent. Un colis « regroupé avec » un autre n'a pas
 * de frais à lui : ses articles partagent ceux de l'autre. Un regroupement invalide (colis absent, soi-même,
 * ou colis lui-même regroupé) est ignoré : le colis garde ses propres frais.
 */
export function groupesColis<T extends ColisRegroupable>(colis: T[]): { principal: T; codes: string[] }[] {
  const parCode = new Map(colis.map((x) => [x.codeSuivi, x]));
  const cible = (x: T) => {
    const t = x.regroupeAvec ? parCode.get(x.regroupeAvec) : undefined;
    return t && t !== x ? t : undefined;
  };
  const principalDe = (x: T) => {
    const t = cible(x);
    return t && !cible(t) ? t : undefined;
  };
  return colis
    .filter((x) => !principalDe(x))
    .map((principal) => ({
      principal,
      codes: [principal.codeSuivi, ...colis.filter((x) => principalDe(x) === principal).map((x) => x.codeSuivi)],
    }));
}

/**
 * Répartit des frais payés en une fois pour plusieurs colis : au prorata du poids s'il est connu pour
 * tous, sinon des frais estimés, sinon à parts égales. Arrondi au centime ; le reste va à la plus grosse
 * part, qui ne peut donc pas devenir négative.
 */
export function repartirFraisColis(
  total: DecimalLike,
  colis: { poidsKg: DecimalLike; fraisEstime: DecimalLike }[],
): { parts: Decimal[]; base: BaseRepartitionColis } {
  const montant = dec0(total);
  const positifs = (valeurs: (Decimal | null)[]) =>
    valeurs.every((v) => v?.gt(0)) ? (valeurs as Decimal[]) : null;
  const poids = positifs(colis.map((x) => dec(x.poidsKg)));
  const estimes = positifs(colis.map((x) => dec(x.fraisEstime)));
  const base: BaseRepartitionColis = poids ? "POIDS" : estimes ? "ESTIME" : "EGAL";
  const coefs = poids ?? estimes ?? colis.map(() => new Decimal(1));
  const somme = coefs.reduce((acc, c) => acc.add(c), new Decimal(0));
  if (somme.isZero()) return { parts: [], base };

  const parts = coefs.map((c) => arrondi2(montant.mul(c).div(somme)));
  const reste = montant.sub(parts.reduce((acc, p) => acc.add(p), new Decimal(0)));
  const plusGrosse = coefs.reduce((iMax, c, i) => (c.gt(coefs[iMax]) ? i : iMax), 0);
  parts[plusGrosse] = parts[plusGrosse].add(reste);
  return { parts, base };
}

/** Frais d'application calculés à partir de la configuration de l'application. */
export function calculerFraisApp(
  fraisType: FraisTypeCode,
  fraisValeur: DecimalLike,
  montantCny: DecimalLike,
): Decimal {
  const valeur = dec0(fraisValeur);
  if (fraisType === "FIXE") return arrondi2(valeur);
  return arrondi2(dec0(montantCny).mul(valeur).div(100));
}

/** Estimation des frais transitaire depuis ses tarifs (au kg et/ou au m³ : on retient le plus élevé). */
export function estimerFraisTransitaire(
  tarifs: { tarifParKg: DecimalLike; tarifParM3: DecimalLike },
  poidsKg: DecimalLike,
  volumeM3: DecimalLike,
): Decimal | null {
  const candidats: Decimal[] = [];
  const tarifKg = dec(tarifs.tarifParKg);
  const tarifM3 = dec(tarifs.tarifParM3);
  const poids = dec(poidsKg);
  const volume = dec(volumeM3);
  if (tarifKg && poids) candidats.push(tarifKg.mul(poids));
  if (tarifM3 && volume) candidats.push(tarifM3.mul(volume));
  if (candidats.length === 0) return null;
  return arrondi2(Decimal.max(...candidats));
}

/**
 * Taux de vente et gain minimum d'un article : un champ vide prend la valeur par défaut des
 * paramètres ; un article personnel n'en a pas. Partagé par l'aperçu du formulaire et l'enregistrement.
 */
export function reglagesVenteArticle(
  a: { destination: DestinationCode; tauxVenteCnyMga?: string | null; gainMinimumMga?: string | null },
  defauts: { tauxVenteDefaut: string; gainMinimumDefaut: string },
): { tauxVenteCnyMga: string | null; gainMinimumMga: string | null } {
  if (a.destination === "PERSONNEL") return { tauxVenteCnyMga: null, gainMinimumMga: null };
  return {
    tauxVenteCnyMga: a.tauxVenteCnyMga?.trim() || defauts.tauxVenteDefaut,
    gainMinimumMga: a.gainMinimumMga?.trim() || defauts.gainMinimumDefaut,
  };
}

export type StatutTotal = "DEFINITIF" | "ESTIME" | "INCOMPLET";

/** Frais d'un colis, dans la devise transitaire de la commande */
export type ColisCalcul = ColisRegroupable & { fraisEstime: DecimalLike; fraisReel: DecimalLike };

export type CommandeCalculInput = {
  montantArticlesCny: DecimalLike;
  fraisAppCny: DecimalLike;
  fraisLivraisonCny: DecimalLike;
  tauxCnyMga: DecimalLike;
  fraisTransitaireEstime: DecimalLike;
  fraisTransitaireReel: DecimalLike;
  deviseTransitaire: DeviseCode;
  tauxDeviseTransitaireMga: DecimalLike;
  /** COLIS : les frais transitaire sont ceux de `colis` ; COMMANDE (défaut) : ceux de la commande */
  modeFraisTransitaire?: ModeFraisCode;
  colis?: ColisCalcul[];
  articles?: (ArticleCalcul & {
    id?: string;
    nom?: string;
    /** Normalisé (voir normaliserCodeSuivi) : rattache l'article à son colis */
    codeSuivi?: string | null;
    statut?: string;
    /** Frais transitaire de la ligne (toutes quantités), dans la devise transitaire de la commande */
    fraisTransitaire?: DecimalLike;
    destination?: DestinationCode;
    tauxVenteCnyMga?: DecimalLike;
    gainMinimumMga?: DecimalLike;
  })[];
};

export type CoutArticle = {
  id?: string;
  nom?: string;
  quantite: Decimal;
  totalLigneCny: Decimal;
  totalLigneMga: Decimal;
  fraisRepartisMga: Decimal;
  coutRevientLigneMga: Decimal;
  coutRevientUnitaireMga: Decimal;
  /**
   * Prix demandé : total 元 × taux de vente + frais répartis (au prix coûtant),
   * relevé à coût de revient + gain minimum × quantité si besoin. Null si personnel.
   */
  prixVenteLigneMga: Decimal | null;
  prixVenteUnitaireMga: Decimal | null;
  /** Gain : total 元 × (taux de vente − taux réel), ou le gain minimum. Null si personnel. */
  margeLigneMga: Decimal | null;
  /** Vrai si le prix a été relevé pour atteindre le gain minimum */
  gainMinimumApplique: boolean;
};

export type TotauxVente = {
  /** À encaisser auprès des clients (articles CLIENT) */
  clientsMga: Decimal;
  /** Valeur de vente des articles en stock (articles STOCK) */
  stockMga: Decimal;
  /** Gain prévu sur les articles CLIENT et STOCK */
  margeMga: Decimal;
  /** Coût de revient des articles personnels */
  personnelMga: Decimal;
};

export type CommandeCalcul = {
  sousTotalCny: Decimal;
  sousTotalMga: Decimal;
  /** Montant transitaire retenu (réel sinon estimé), dans sa devise d'origine */
  fraisTransitaireDevise: Decimal | null;
  fraisTransitaireMga: Decimal | null;
  /** Taux utilisé pour convertir les frais transitaire vers MGA */
  tauxTransitaireUtilise: Decimal | null;
  coutTotalMga: Decimal;
  statutTotal: StatutTotal;
  coutsArticles: CoutArticle[];
  ventes: TotauxVente;
  /** Frais transitaire de la commande (mode COMMANDE) et de chaque colis principal (mode COLIS) */
  repartitionTransitaire: { commande: InfoTransitaire; colis: Record<string, InfoTransitaire> };
};

export type InfoTransitaire = {
  /** Répartition entre les articles */
  base: BaseRepartition;
  /** Somme des frais transitaire des articles (devise transitaire), si chacun en a un */
  fraisArticles: Decimal | null;
};

/**
 * Calcule sous-totaux, frais transitaire convertis, total et coût de revient par article.
 * Frais d'application et de livraison : répartis entre tous les articles au prorata de leur valeur.
 * Frais transitaire : entre tous les articles en mode COMMANDE ; en mode COLIS, ceux de chaque colis (ou
 * groupe de colis regroupés) entre ses articles. Montant retenu : réel, sinon estimé, sinon la somme des frais
 * transitaire des articles ; réparti selon les frais de chaque article s'ils en ont tous un.
 * @param tauxActuels taux du jour, utilisés en secours si la commande n'a pas de taux transitaire enregistré
 */
export function calculerCommande(
  c: CommandeCalculInput,
  tauxActuels?: Partial<Record<DeviseCode, DecimalLike>>,
): CommandeCalcul {
  const tauxCny = dec0(c.tauxCnyMga);
  const montantArticles = dec0(c.montantArticlesCny);
  const fraisApp = dec0(c.fraisAppCny);
  const fraisLivraison = dec0(c.fraisLivraisonCny);

  const sousTotalCny = montantArticles.add(fraisApp).add(fraisLivraison);
  const sousTotalMga = sousTotalCny.mul(tauxCny);

  const articles = c.articles ?? [];
  const parColis = c.modeFraisTransitaire === "COLIS";
  const tous = articles.map((_, i) => i);
  // Un frais par colis principal, couvrant les codes des colis regroupés avec lui. Colis sans article
  // (code modifié entre-temps) : ses frais restent comptés, sur tous les articles
  const groupes = (parColis ? groupesColis(c.colis ?? []) : []).map((g) => {
    const indices = tous.filter((i) => g.codes.includes(articles[i].codeSuivi ?? ""));
    return { ...g, indices: indices.length > 0 ? indices : tous, aDesArticles: indices.length > 0 };
  });
  const fraisArticlesDe = (indices: number[]) => fraisTransitaireArticles(indices.map((i) => articles[i]))?.total ?? null;
  // Montant retenu : réel, sinon estimé, sinon d'après les frais transitaire des articles
  const retenu = (reel: DecimalLike, estime: DecimalLike, fraisArticles: Decimal | null) => ({
    montant: dec(reel) ?? dec(estime) ?? fraisArticles,
    reel: !!dec(reel),
  });
  const fraisArticlesCommande = parColis ? null : fraisArticlesDe(tous);
  const fraisGroupes = groupes.map((g) =>
    retenu(g.principal.fraisReel, g.principal.fraisEstime, g.aDesArticles ? fraisArticlesDe(g.indices) : null),
  );

  let fraisTransitaireDevise: Decimal | null;
  let statutTotal: StatutTotal;
  if (parColis) {
    const connus = fraisGroupes.flatMap((f) => (f.montant ? [f.montant] : []));
    fraisTransitaireDevise = connus.length > 0 ? connus.reduce((acc, f) => acc.add(f), new Decimal(0)) : null;
    // Un article (non annulé) sans code de suivi n'est encore dans aucun colis : ses frais manquent
    const articleHorsColis = articles.some((a) => a.statut !== "ANNULEE" && !a.codeSuivi);
    statutTotal =
      groupes.length === 0 || connus.length < groupes.length || articleHorsColis
        ? "INCOMPLET"
        : fraisGroupes.every((f) => f.reel)
          ? "DEFINITIF"
          : "ESTIME";
  } else {
    const f = retenu(c.fraisTransitaireReel, c.fraisTransitaireEstime, fraisArticlesCommande);
    fraisTransitaireDevise = f.montant;
    statutTotal = f.reel ? "DEFINITIF" : f.montant ? "ESTIME" : "INCOMPLET";
  }

  let tauxTransitaireUtilise: Decimal | null = null;
  if (c.deviseTransitaire === "MGA") tauxTransitaireUtilise = new Decimal(1);
  else
    tauxTransitaireUtilise =
      dec(c.tauxDeviseTransitaireMga) ??
      (c.deviseTransitaire === "CNY" ? tauxCny : null) ??
      dec(tauxActuels?.[c.deviseTransitaire]);

  const fraisTransitaireMga =
    fraisTransitaireDevise && tauxTransitaireUtilise
      ? fraisTransitaireDevise.mul(tauxTransitaireUtilise)
      : null;

  const coutTotalMga = sousTotalMga.add(fraisTransitaireMga ?? 0);

  // Répartition d'un montant entre des articles (voir coefsRepartition) ; renvoie la base utilisée
  const fraisRepartisParArticle = articles.map(() => new Decimal(0));
  const repartir = (montantMga: Decimal | null, indices: number[], transitaire: boolean) => {
    const { coefs, base } = coefsRepartition(
      indices.map((i) => articles[i]),
      transitaire,
    );
    const somme = coefs.reduce((acc, x) => acc.add(x), new Decimal(0));
    if (montantMga && somme.gt(0)) {
      indices.forEach((i, k) => {
        fraisRepartisParArticle[i] = fraisRepartisParArticle[i].add(montantMga.mul(coefs[k]).div(somme));
      });
    }
    return base;
  };
  repartir(fraisApp.add(fraisLivraison).mul(tauxCny), tous, false);
  const repartitionTransitaire: CommandeCalcul["repartitionTransitaire"] = {
    commande: { base: repartir(parColis ? null : fraisTransitaireMga, tous, true), fraisArticles: fraisArticlesCommande },
    colis: {},
  };
  groupes.forEach((g, j) => {
    const montant = fraisGroupes[j].montant;
    const frais = montant && tauxTransitaireUtilise ? montant.mul(tauxTransitaireUtilise) : null;
    repartitionTransitaire.colis[g.principal.codeSuivi] = {
      base: repartir(frais, g.indices, true),
      fraisArticles: g.aDesArticles ? fraisArticlesDe(g.indices) : null,
    };
  });

  const coutsArticles: CoutArticle[] = articles.map((a, i) => {
    const quantite = dec0(a.quantite);
    const ligneCny = totalLigneCny(a);
    const ligneMga = ligneCny.mul(tauxCny);
    const fraisRepartis = fraisRepartisParArticle[i];
    const coutLigne = ligneMga.add(fraisRepartis);
    const tauxVente = a.destination === "PERSONNEL" ? null : dec(a.tauxVenteCnyMga);
    let prixVente = tauxVente ? ligneCny.mul(tauxVente).add(fraisRepartis) : null;
    const prixPlancher = coutLigne.add(dec0(a.gainMinimumMga).mul(quantite));
    const gainMinimumApplique = !!prixVente && prixVente.lt(prixPlancher);
    if (gainMinimumApplique) prixVente = prixPlancher;
    return {
      id: a.id,
      nom: a.nom,
      quantite,
      totalLigneCny: ligneCny,
      totalLigneMga: ligneMga,
      fraisRepartisMga: fraisRepartis,
      coutRevientLigneMga: coutLigne,
      coutRevientUnitaireMga: quantite.gt(0) ? coutLigne.div(quantite) : new Decimal(0),
      prixVenteLigneMga: prixVente,
      prixVenteUnitaireMga: prixVente && quantite.gt(0) ? prixVente.div(quantite) : null,
      margeLigneMga: prixVente ? prixVente.sub(coutLigne) : null,
      gainMinimumApplique,
    };
  });

  const ventes: TotauxVente = {
    clientsMga: new Decimal(0),
    stockMga: new Decimal(0),
    margeMga: new Decimal(0),
    personnelMga: new Decimal(0),
  };
  articles.forEach((a, i) => {
    const cout = coutsArticles[i];
    if (a.destination === "PERSONNEL") ventes.personnelMga = ventes.personnelMga.add(cout.coutRevientLigneMga);
    if (!cout.prixVenteLigneMga) return;
    if (a.destination === "CLIENT") ventes.clientsMga = ventes.clientsMga.add(cout.prixVenteLigneMga);
    else ventes.stockMga = ventes.stockMga.add(cout.prixVenteLigneMga);
    ventes.margeMga = ventes.margeMga.add(cout.margeLigneMga ?? 0);
  });

  return {
    sousTotalCny,
    sousTotalMga,
    fraisTransitaireDevise,
    fraisTransitaireMga,
    tauxTransitaireUtilise,
    coutTotalMga,
    statutTotal,
    coutsArticles,
    ventes,
    repartitionTransitaire,
  };
}
