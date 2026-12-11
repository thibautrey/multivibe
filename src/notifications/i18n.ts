/**
 * Locale support for account emails.
 *
 * The instance language is an administrator setting: every template renders in
 * it, so a French instance sends French email without asking each member. The
 * English sentence is the source of truth and the French catalog is keyed by
 * it, exactly like the dashboard catalog: a missing entry degrades to readable
 * English instead of an untranslated token.
 */

export type EmailLocale = "en" | "fr";

export const EMAIL_LOCALES: readonly EmailLocale[] = ["en", "fr"];

export const EMAIL_LOCALE_LABELS: Record<EmailLocale, string> = {
  en: "English",
  fr: "Français",
};

/** Accept `fr`, `fr-FR`, `FR_ca`; anything else leaves the choice open. */
export function normalizeEmailLocale(value: unknown): EmailLocale | undefined {
  const tag = String(value ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!tag) return undefined;
  if (tag === "fr" || tag.startsWith("fr-")) return "fr";
  if (tag === "en" || tag.startsWith("en-")) return "en";
  return undefined;
}

/** `fr-FR` gives the expected grouping, decimal comma and month names. */
function intlTag(locale: EmailLocale): string {
  return locale === "fr" ? "fr-FR" : "en-US";
}

/**
 * French copy, keyed by the English sentence used in the template. Placeholders
 * use `{name}` so a translation cannot drop an interpolated value silently:
 * the placeholder-coverage test rejects a mismatch.
 */
const FR_CATALOG: Record<string, string> = {
  // Shared shell
  "Hi {name},": "Bonjour {name},",
  "Hi,": "Bonjour,",
  "You are receiving this email because you have a MultiVibe account.":
    "Vous recevez cet e-mail car vous avez un compte MultiVibe.",
  "Unsubscribe from product tips": "Se désabonner des conseils produit",
  "Unsubscribe from usage recaps": "Se désabonner des récapitulatifs d'usage",
  "Unsubscribe from subscription offers": "Se désabonner des offres d'abonnement",
  "Unsubscribe from all MultiVibe emails": "Se désabonner de tous les e-mails MultiVibe",
  // Master unsubscribe page
  "You are unsubscribed": "Vous êtes désabonné",
  "You are subscribed again": "Vous êtes réabonné",
  "This link is no longer valid": "Ce lien n'est plus valide",
  "MultiVibe will not send you product tips, usage recaps or subscription offers anymore. Password, invitation and billing emails about your account are still delivered.":
    "MultiVibe ne vous enverra plus de conseils produit, de récapitulatifs d'usage ni d'offres d'abonnement. Les e-mails de mot de passe, d'invitation et de facturation concernant votre compte continuent d'être envoyés.",
  "MultiVibe will send you its product tips, usage recaps and subscription offers again.":
    "MultiVibe vous enverra de nouveau ses conseils produit, récapitulatifs d'usage et offres d'abonnement.",
  "Clicked by mistake? You can undo this right now.":
    "Cliqué par erreur ? Vous pouvez annuler tout de suite.",
  "Undo: subscribe me again": "Annuler : me réabonner",
  "Unsubscribe again": "Me désabonner à nouveau",
  "This unsubscribe link is unknown or has expired. Sign in and open":
    "Ce lien de désabonnement est inconnu ou a expiré. Connectez-vous et ouvrez",
  "to manage product emails.": "pour gérer les e-mails produit.",
  "Email preferences": "Préférences e-mail",
  // Counted nouns
  request: "requête",
  requests: "requêtes",
  day: "jour",
  days: "jours",
  model: "modèle",
  models: "modèles",
  // Labels reused across data-heavy emails
  Period: "Période",
  Tokens: "Jetons",
  Requests: "Requêtes",
  "Active days": "Jours actifs",
  "Estimated cost": "Coût estimé",
  "Average response": "Réponse moyenne",
  "Success rate": "Taux de réussite",
  "Top model": "Modèle principal",
  "Busiest day": "Jour le plus actif",
  "Busiest month": "Mois le plus actif",
  "Favorite day": "Jour préféré",
  "Models explored": "Modèles explorés",
  "Longest streak": "Plus longue série",
  "Rank this week": "Classement cette semaine",
  "Rank this month": "Classement ce mois-ci",
  "Rank this year": "Classement cette année",
  Instance: "Instance",
  "Open Activity": "Ouvrir l'activité",
  // balance_low
  "Your MultiVibe credit is low": "Votre crédit MultiVibe est faible",
  "Your available credit is {balance}. Add credit to keep requests running.":
    "Votre crédit disponible est de {balance}. Ajoutez du crédit pour que vos requêtes continuent d'aboutir.",
  "Your credit is running low": "Votre crédit arrive à épuisement",
  "{greeting} your available MultiVibe credit is {balance}. Add credit to keep your requests running without interruption.":
    "{greeting} votre crédit MultiVibe disponible est de {balance}. Ajoutez du crédit pour que vos requêtes continuent sans interruption.",
  "Available credit": "Crédit disponible",
  "Low-balance threshold": "Seuil de crédit faible",
  "Add credit": "Ajouter du crédit",
  // topup_succeeded
  "Your MultiVibe top-up succeeded": "Votre recharge MultiVibe a réussi",
  "{amount} was added to your MultiVibe balance.":
    "{amount} ont été ajoutés à votre solde MultiVibe.",
  "Top-up confirmed": "Recharge confirmée",
  "{greeting} {amount} was added to your MultiVibe balance. You can keep using MultiVibe right away.":
    "{greeting} {amount} ont été ajoutés à votre solde MultiVibe. Vous pouvez continuer à utiliser MultiVibe immédiatement.",
  "Amount added": "Montant ajouté",
  "New balance": "Nouveau solde",
  "View billing": "Voir la facturation",
  // credit_added
  "Credit added to your MultiVibe account":
    "Du crédit a été ajouté à votre compte MultiVibe",
  "{amount} was added to your MultiVibe account by an administrator.":
    "Un administrateur a ajouté {amount} à votre compte MultiVibe.",
  "Credit added": "Crédit ajouté",
  "{greeting} an administrator added {amount} to your MultiVibe account. You can keep using MultiVibe right away.":
    "{greeting} un administrateur a ajouté {amount} à votre compte MultiVibe. Vous pouvez continuer à utiliser MultiVibe immédiatement.",
  "New prepaid balance": "Nouveau solde prépayé",
  Note: "Note",
  "View credit": "Voir le crédit",
  // test_email
  "Your MultiVibe email notifications are working":
    "Vos notifications e-mail MultiVibe fonctionnent",
  "This is a delivery check from your MultiVibe dashboard.":
    "Ceci est un test d'acheminement depuis votre tableau de bord MultiVibe.",
  "Email delivery works": "L'envoi d'e-mails fonctionne",
  "{greeting} this message was sent by your MultiVibe dashboard to confirm that account emails reach this inbox. No action is needed.":
    "{greeting} ce message a été envoyé par votre tableau de bord MultiVibe pour confirmer que les e-mails de compte arrivent bien dans cette boîte. Aucune action n'est nécessaire.",
  "Open MultiVibe": "Ouvrir MultiVibe",
  // spend_limit_reached
  "You reached your MultiVibe spend limit":
    "Vous avez atteint votre plafond de dépenses MultiVibe",
  "Your MultiVibe spending reached the {limit} limit.":
    "Vos dépenses MultiVibe ont atteint le plafond de {limit}.",
  "Your MultiVibe spending reached the {limit} limit for {period}.":
    "Vos dépenses MultiVibe ont atteint le plafond de {limit} pour {period}.",
  "Spend limit reached": "Plafond de dépenses atteint",
  "{greeting} your MultiVibe spending reached the {limit} limit. Add credit or review your billing settings to keep using MultiVibe.":
    "{greeting} vos dépenses MultiVibe ont atteint le plafond de {limit}. Ajoutez du crédit ou vérifiez vos réglages de facturation pour continuer à utiliser MultiVibe.",
  "{greeting} your MultiVibe spending reached the {limit} limit for {period}. Add credit or review your billing settings to keep using MultiVibe.":
    "{greeting} vos dépenses MultiVibe ont atteint le plafond de {limit} pour {period}. Ajoutez du crédit ou vérifiez vos réglages de facturation pour continuer à utiliser MultiVibe.",
  "Spend limit": "Plafond de dépenses",
  "Amount spent": "Montant dépensé",
  "Review billing": "Vérifier la facturation",
  // onboarding_connect_provider
  "One place for all your AI accounts": "Tous vos comptes IA au même endroit",
  "Add your own provider accounts once, then use them from every tool.":
    "Ajoutez une seule fois vos comptes de fournisseurs, puis utilisez-les depuis tous vos outils.",
  "All your AI accounts in one place": "Tous vos comptes IA au même endroit",
  "Did you know you can add your own provider accounts to MultiVibe? OpenAI (a ChatGPT subscription or an API key), Anthropic, GitHub Copilot, Grok Build, Mistral, Z.AI, and any OpenAI-compatible endpoint. Add them once and every tool that talks to MultiVibe can use them, so you no longer reconfigure the same accounts each time you try something new.":
    "Saviez-vous que vous pouvez ajouter vos propres comptes de fournisseurs à MultiVibe ? OpenAI (un abonnement ChatGPT ou une clé API), Anthropic, GitHub Copilot, Grok Build, Mistral, Z.AI, et tout point de terminaison compatible OpenAI. Ajoutez-les une fois et tous les outils qui parlent à MultiVibe pourront les utiliser : vous n'aurez plus à reconfigurer les mêmes comptes à chaque nouvel essai.",
  "Add your provider accounts": "Ajouter vos comptes de fournisseurs",
  // onboarding_create_api_key
  "Create your first MultiVibe API key": "Créez votre première clé API MultiVibe",
  "One key connects every OpenAI-compatible client.":
    "Une seule clé connecte tous les clients compatibles OpenAI.",
  "One key, every client": "Une clé, tous vos clients",
  "Create an API key for each app you connect. A key is shown once, works with any OpenAI-compatible client, and can be revoked at any time from the API keys page.":
    "Créez une clé API pour chaque application que vous connectez. Une clé n'est affichée qu'une fois, fonctionne avec tout client compatible OpenAI et peut être révoquée à tout moment depuis la page des clés API.",
  "Create an API key": "Créer une clé API",
  // onboarding_first_request
  "Make your first request through MultiVibe":
    "Envoyez votre première requête via MultiVibe",
  "Point your client at MultiVibe and send a first request.":
    "Configurez votre client sur MultiVibe et envoyez une première requête.",
  "Your first request is one line away": "Votre première requête est à une ligne",
  "Point your client at this instance's API endpoint and use the key you created. The documentation has ready-to-copy examples for the Responses and Chat Completions APIs, so the first request only takes a minute.":
    "Configurez votre client sur le point de terminaison API de cette instance et utilisez la clé que vous avez créée. La documentation propose des exemples prêts à copier pour les API Responses et Chat Completions : la première requête ne prend qu'une minute.",
  "Open the quickstart": "Ouvrir le démarrage rapide",
  // onboarding_explore_features
  "Get more out of MultiVibe": "Tirez plus de MultiVibe",
  "Activity, model aliases and separate keys for every app.":
    "Activité, alias de modèles et clés distinctes pour chaque application.",
  "What else MultiVibe can do": "Ce que MultiVibe sait faire d'autre",
  "Now that requests are flowing, the Activity view shows latency, tokens and cost per request. Model aliases route a task to the right model, and separate API keys keep each application's usage distinct.":
    "Maintenant que les requêtes circulent, la vue Activité affiche la latence, les jetons et le coût par requête. Les alias de modèles envoient une tâche vers le bon modèle, et des clés API distinctes gardent l'usage de chaque application séparé.",
  // weekly_digest
  "Your MultiVibe week in numbers": "Votre semaine MultiVibe en chiffres",
  "{requests} requests, {tokens} tokens and {days} active days.":
    "{requests} requêtes, {tokens} jetons et {days} jours actifs.",
  "Your week on MultiVibe": "Votre semaine sur MultiVibe",
  "{greeting} here is your week in numbers: {requests} across {days}, with a {rate} success rate.":
    "{greeting} voici votre semaine en chiffres : {requests} sur {days}, avec un taux de réussite de {rate}.",
  "Last 7 days": "7 derniers jours",
  "{in} in · {out} out": "{in} en entrée · {out} en sortie",
  "{count} of 7": "{count} sur 7",
  "{model} · {requests}": "{model} · {requests}",
  "{day} · {requests}": "{day} · {requests}",
  "#{rank} of {total}": "#{rank} sur {total}",
  "ahead of {percent}% of members": "devant {percent} % des membres",
  // weekly_digest — carbon footprint
  "Carbon footprint": "Empreinte carbone",
  "{rate} of your tokens ran on a hosted runtime":
    "{rate} de vos jetons ont tourné sur un runtime hébergé",
  "Same tokens on {provider}": "Les mêmes jetons chez {provider}",
  "+{count} other provider": "+{count} autre fournisseur",
  "+{count} other providers": "+{count} autres fournisseurs",
  // subscription_offer
  "the subscription plan": "l'abonnement",
  "Last {days} days": "{days} derniers jours",
  "Prepaid usage ({days} days)": "Usage prépayé ({days} jours)",
  "{requests} · {tokens} tokens": "{requests} · {tokens} jetons",
  "{price}/month": "{price}/mois",
  "Estimated saving": "Économie estimée",
  Plan: "Offre",
  "Plan price": "Prix de l'offre",
  "{price} per month": "{price} par mois",
  "Start your week saving {amount} on MultiVibe":
    "Commencez la semaine en économisant {amount} sur MultiVibe",
  "Your last {days} days cost {cost}; the {plan} plan is {price}/month.":
    "Vos {days} derniers jours ont coûté {cost} ; l'offre {plan} est à {price}/mois.",
  "Start your week with lower usage costs":
    "Commencez la semaine avec des coûts d'usage plus bas",
  "{greeting} over the last {days} days your pay-as-you-go usage used {cost} of prepaid credit. Switching to the {plan} plan at {price}/month would have cost {price} for the same period — about {savings} less. Start the week with your usage costs under control.":
    "{greeting} sur les {days} derniers jours, votre usage à l'acte a consommé {cost} de crédit prépayé. Passer à l'offre {plan} à {price}/mois n'aurait coûté que {price} pour la même période — environ {savings} de moins. Commencez la semaine en gardant vos coûts d'usage sous contrôle.",
  "See the plans": "Voir les offres",
  "Estimate based on your recorded prepaid pay-as-you-go usage and the plan's published monthly price; plan usage limits may apply. Ask your workspace administrator to switch you to a plan.":
    "Estimation basée sur votre usage prépayé enregistré et sur le prix mensuel publié de l'offre ; des limites d'usage peuvent s'appliquer. Demandez à l'administrateur de votre espace de vous faire passer sur une offre.",
  // subscription_offer - off-peak option
  "Off-peak plan": "Offre heures creuses",
  "{plan} · {price}/month": "{plan} · {price}/mois",
  "about {percent} of your peak work moved":
    "environ {percent} de votre travail en heures pleines déplacé",
  "Run anything on-peak": "Tout exécuter en heures pleines",
  "{cost} of usage in {days} days": "{cost} d'usage en {days} jours",
  "Off-peak hours": "Heures creuses",
  "Projected usage ({days} days)": "Usage projeté ({days} jours)",
  "{cost} off-peak": "{cost} en heures creuses",
  "No timing rules": "Sans contrainte horaire",
  "{plan} · {price} per month": "{plan} · {price} par mois",
  "Save {amount} a month by moving some work off-peak":
    "Économisez {amount} par mois en déplaçant une partie du travail en heures creuses",
  "Your last {days} days cost {cost}; moving about {percent} of your peak work off-peak fits the {plan} plan at {price}/month.":
    "Vos {days} derniers jours ont coûté {cost} ; en déplaçant environ {percent} de votre travail en heures pleines vers les heures creuses, l'offre {plan} à {price}/mois suffit.",
  "Two ways to lower your usage costs": "Deux façons de réduire vos coûts d'usage",
  "{greeting} over the last {days} days your pay-as-you-go usage used {cost} of prepaid credit. Moving about {percent} of your on-peak work into the off-peak hours{window} brings that usage to about {projected}, and the {plan} plan at {price}/month then covers it — about {savings} less over the period.{peak} Start the week with your usage costs under control.":
    "{greeting} sur les {days} derniers jours, votre usage à l'acte a consommé {cost} de crédit prépayé. En déplaçant environ {percent} de votre travail en heures pleines vers les heures creuses{window}, cet usage revient à environ {projected}, et l'offre {plan} à {price}/mois le couvre alors — environ {savings} de moins sur la période.{peak} Commencez la semaine en gardant vos coûts d'usage sous contrôle.",
  " If you would rather keep every request on-peak, the {peakPlan} plan at {peakPrice}/month is sized for that with no timing rules.":
    " Si vous préférez garder toutes vos requêtes en heures pleines, l'offre {peakPlan} à {peakPrice}/mois est dimensionnée pour cela, sans contrainte horaire.",
  "Compare the plans": "Comparer les offres",
  "Estimates use your recorded prepaid usage, the operator's off-peak rate card and the plan's published monthly price; the lower rate only applies while your work actually runs inside the off-peak window, and plan usage limits may apply. Ask your workspace administrator to switch you to a plan.":
    "Les estimations reposent sur votre usage prépayé enregistré, la grille heures creuses de l'opérateur et le prix mensuel publié de l'offre ; le tarif réduit ne s'applique que si votre travail s'exécute réellement dans la plage heures creuses, et des limites d'usage peuvent s'appliquer. Demandez à l'administrateur de votre espace de vous faire passer sur une offre.",

  // yearly_recap
  "Your MultiVibe year in review": "Votre année MultiVibe en revue",
  "{requests} requests, {tokens} tokens and {days} active days in {year}.":
    "{requests} requêtes, {tokens} jetons et {days} jours actifs en {year}.",
  "Your {year} on MultiVibe": "Votre {year} sur MultiVibe",
  "{greeting} here is your {year} on MultiVibe: {requests}, {tokens} tokens across {days}, a {rate} success rate.":
    "{greeting} voici votre {year} sur MultiVibe : {requests}, {tokens} jetons sur {days}, un taux de réussite de {rate}.",
  "{greeting} here is your {year} on MultiVibe: {requests}, {tokens} tokens across {days}, a {rate} success rate{suffix}.":
    "{greeting} voici votre {year} sur MultiVibe : {requests}, {tokens} jetons sur {days}, un taux de réussite de {rate}{suffix}.",
  ", and a {count}-day streak": " et une série de {count} jours",
  "Jan 1 – Dec 24, {year}": "1 janv. – 24 déc. {year}",
  // member_invite
  "Invitation expires": "Expiration de l'invitation",
  "You're invited to MultiVibe": "Vous êtes invité sur MultiVibe",
  "Set a password to activate your MultiVibe account.":
    "Définissez un mot de passe pour activer votre compte MultiVibe.",
  "Your MultiVibe account is ready": "Votre compte MultiVibe est prêt",
  "{greeting} an administrator invited you to this MultiVibe instance. Set a password to activate your account, then connect a provider or create an API key to get started.":
    "{greeting} un administrateur vous a invité sur cette instance MultiVibe. Définissez un mot de passe pour activer votre compte, puis connectez un fournisseur ou créez une clé API pour commencer.",
  "Accept invitation": "Accepter l'invitation",
  // password_reset
  "Reset link expires": "Expiration du lien de réinitialisation",
  "Reset your MultiVibe password": "Réinitialisez votre mot de passe MultiVibe",
  "Choose a new password for your MultiVibe account.":
    "Choisissez un nouveau mot de passe pour votre compte MultiVibe.",
  "Reset your password": "Réinitialisez votre mot de passe",
  "{greeting} a password reset was requested for your MultiVibe account. Choose a new password with the button below. If you did not ask for this, you can ignore this email: your password has not changed.":
    "{greeting} une réinitialisation de mot de passe a été demandée pour votre compte MultiVibe. Choisissez un nouveau mot de passe avec le bouton ci-dessous. Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail : votre mot de passe n'a pas changé.",
  "Choose a new password": "Choisir un nouveau mot de passe",
  "This link is single-use and expires after one hour.":
    "Ce lien est à usage unique et expire au bout d'une heure.",
  // billing_carry_over_enabled
  "Your unused subscription credit now carries over":
    "Votre crédit d'abonnement non consommé est désormais reporté",
  "Credit you do not spend this month is added to the next one, at no extra cost.":
    "Le crédit que vous ne dépensez pas ce mois-ci est ajouté au mois suivant, sans frais supplémentaires.",
  "Keep what you do not spend": "Gardez ce que vous ne dépensez pas",
  "{greeting} your subscription now carries over the credit you leave unused. Whatever remains of this month's credit is added to the next month, and the price of your subscription does not change. While you spend that carried balance, your usual 5-hour and weekly limits do not apply; they resume once it is gone.":
    "{greeting} votre abonnement reporte désormais le crédit que vous n'utilisez pas. Ce qu'il reste du crédit de ce mois-ci est ajouté au mois suivant, et le prix de votre abonnement ne change pas. Pendant que vous dépensez ce report, vos limites habituelles de 5 heures et hebdomadaire ne s'appliquent pas ; elles reprennent une fois qu'il est épuisé.",
  "Your plan": "Votre offre",
  "Monthly credit": "Crédit mensuel",
  "See my credit": "Voir mon crédit",
};

/** Every French entry, for the placeholder-coverage test. */
export const EMAIL_FR_CATALOG: Readonly<Record<string, string>> = FR_CATALOG;

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

/** Translate one English sentence; an unknown key stays readable English. */
export function emailText(
  locale: EmailLocale,
  source: string,
  vars?: Record<string, string | number>,
): string {
  const template = locale === "fr" ? FR_CATALOG[source] ?? source : source;
  return interpolate(template, vars);
}

/** "Hi Alice," / "Bonjour Alice,"; no name still reads as a full greeting. */
export function emailGreeting(locale: EmailLocale, recipientName?: string): string {
  const name = String(recipientName ?? "").trim();
  return name ? emailText(locale, "Hi {name},", { name }) : emailText(locale, "Hi,");
}

export function emailCount(locale: EmailLocale, value: number): string {
  return new Intl.NumberFormat(intlTag(locale), { maximumFractionDigits: 0 }).format(
    Number.isFinite(value) ? Math.round(value) : 0,
  );
}

/** A calendar year is never grouped: `2026`, not `2,026`. */
export function emailYear(locale: EmailLocale, value: number): string {
  return new Intl.NumberFormat(intlTag(locale), {
    useGrouping: false,
    maximumFractionDigits: 0,
  }).format(Number.isFinite(value) ? Math.round(value) : 0);
}

/** Token volumes read better as `2.4M` (fr: `2,4 M`) than as an exact number. */
export function emailCompact(locale: EmailLocale, value: number): string {
  return new Intl.NumberFormat(intlTag(locale), {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(Number.isFinite(value) ? value : 0);
}

export function emailPercent(locale: EmailLocale, value: number): string {
  const bounded = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  const digits = new Intl.NumberFormat(intlTag(locale), {
    maximumFractionDigits: 1,
  }).format(bounded);
  // French typography separates the number and the percent sign with a space.
  return locale === "fr" ? `${digits} %` : `${digits}%`;
}

/**
 * Grams of CO₂e, switching to kilograms above 1 kg so a busy week stays
 * readable. The unit keeps a narrow no-break space, French typography included.
 */
export function emailGrams(locale: EmailLocale, value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value >= 1000) {
    const kilograms = new Intl.NumberFormat(intlTag(locale), { maximumFractionDigits: 2 }).format(value / 1000);
    return `${kilograms} kg CO₂e`;
  }
  const grams = new Intl.NumberFormat(intlTag(locale), {
    maximumFractionDigits: value < 10 ? 1 : 0,
  }).format(value);
  return `${grams} g CO₂e`;
}

export function emailLatency(locale: EmailLocale, value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  if (value < 1_000) return `${emailCount(locale, value)} ms`;
  const digits = value >= 10_000 ? 0 : 1;
  const seconds = new Intl.NumberFormat(intlTag(locale), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value / 1_000);
  return `${seconds} s`;
}

export function emailDate(locale: EmailLocale, epochMs: number): string {
  return new Intl.DateTimeFormat(intlTag(locale), {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(epochMs));
}

/** `1 request` / `2 requêtes`: the counted noun is translated, the number is not. */
export function emailCounted(
  locale: EmailLocale,
  count: number,
  singular: string,
  plural: string,
): string {
  return `${emailCount(locale, count)} ${emailText(locale, count === 1 ? singular : plural)}`;
}
