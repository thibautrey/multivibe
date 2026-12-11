const catalog: Record<string, string> = {
  "Known provider": "Fournisseur connu",
  "Add known provider": "Ajouter un fournisseur connu",
  "Add custom reference": "Ajouter une référence personnalisée",
  "Suggest model mappings": "Proposer les modèles équivalents",
  "Scenario": "Scénario",
  "Low estimate": "Estimation basse",
  "Central estimate": "Estimation centrale",
  "High estimate": "Estimation haute",
  "Carbon basis": "Base carbone",
  "Location-based": "Localisation",
  "Market-based": "Marché",
  "gCO₂e per 1k tokens": "gCO₂e pour 1k tokens",
  "Known-provider figures are estimates: inference only, per 1,000 visible output tokens, and the scenarios are not confidence intervals.":
    "Les chiffres des fournisseurs connus sont des estimations : inférence seule, pour 1 000 tokens de sortie visibles, et les scénarios ne sont pas des intervalles de confiance.",
  "Every local runtime is listed here. Set its grid and one energy value to price it; cloud providers stay out because their grid is not ours.":
    "Tous vos runtimes locaux sont listés ici. Indiquez leur réseau et une valeur d'énergie pour les chiffrer ; les fournisseurs cloud restent exclus, leur réseau n'étant pas le nôtre.",
  "No local runtime yet. Add an OpenAI-compatible runtime under Providers and its grid appears here.":
    "Aucun runtime local pour l'instant. Ajoutez un runtime compatible OpenAI dans Fournisseurs et son réseau apparaîtra ici.",
  "Daily energy (kWh/day)": "Énergie quotidienne (kWh/jour)",
  "Select a grid": "Choisir un réseau",
  "Save": "Enregistrer",
  "Set its own value": "Saisir sa propre valeur",
  "One runtime per machine carries its draw: leave this empty if another row already does.":
    "Un seul runtime par machine porte sa consommation : laissez vide si une autre ligne s'en charge déjà.",
  "Counted once per machine": "Compté une fois par machine",
  "Already counted with {runtime}": "Déjà compté avec {runtime}",
  "Also counts {runtime} on this machine": "Compte aussi {runtime} sur cette machine",
  "Also counts {count} runtimes on this machine": "Compte aussi {count} runtimes sur cette machine",
  "Runtime saved. The next snapshot prices it.": "Runtime enregistré. Le prochain relevé le chiffrera.",
  "The runtime could not be saved.": "Le runtime n'a pas pu être enregistré.",
  "{count} cloud providers stay out of the estimate": "{count} fournisseurs cloud restent hors de l'estimation",
  "No grid data is available for a cloud provider.": "Aucune donnée de réseau n'est disponible pour un fournisseur cloud.",
  // Tab and hero
  "Grid intensity and runtime emissions": "Intensité du réseau et émissions des runtimes",
  "Estimated footprint": "Empreinte estimée",
  "Every day MultiVibe saves the production mix and the CO₂e intensity of each European grid. A self-hosted runtime then turns its daily energy estimate into grams of CO₂e per million tokens it serves.":
    "Chaque jour, MultiVibe enregistre le mix de production et l'intensité en CO₂e de chaque réseau européen. Pour un runtime auto-hébergé, son estimation d'énergie quotidienne est ensuite convertie en grammes de CO₂e par million de tokens servis.",
  "Range": "Période",
  "Last {count} days": "{count} derniers jours",
  "Refresh snapshot": "Actualiser l'instantané",
  "Refreshing snapshot…": "Actualisation de l'instantané…",
  "Snapshot updated.": "Instantané mis à jour.",
  "The snapshot could not be started.": "L'actualisation de l'instantané n'a pas pu démarrer.",
  "The snapshot is still running. Reload this page in a few minutes.":
    "L'instantané est toujours en cours. Rechargez cette page dans quelques minutes.",
  "Carbon data could not be loaded. Try refreshing.":
    "Les données carbone n'ont pas pu être chargées. Essayez d'actualiser.",
  "No snapshot has been saved yet. Refresh the snapshot to collect the European grids.":
    "Aucun instantané n'a encore été enregistré. Actualisez l'instantané pour collecter les réseaux européens.",

  // Metrics
  "CO₂e emitted": "CO₂e émis",
  "Over the selected range, from the runtimes below.": "Sur la période choisie, pour les runtimes ci-dessous.",
  "Energy consumed": "Énergie consommée",
  "Daily estimate × number of days.": "Estimation journalière × nombre de jours.",
  "CO₂e per million tokens": "CO₂e par million de tokens",
  "CO₂e per million generated tokens": "CO₂e par million de tokens générés",
  "Tokens served by these runtimes: {tokens}.": "Tokens servis par ces runtimes : {tokens}.",
  "Tokens across MultiVibe": "Tokens sur l'ensemble de MultiVibe",
  "Includes cloud providers, which have no grid estimate.":
    "Inclut les fournisseurs cloud, pour lesquels aucune estimation de réseau n'existe.",

  // Runtime table
  "Self-hosted runtimes": "Runtimes auto-hébergés",
  "Set the grid country and the daily energy estimate on each local runtime in Providers.":
    "Renseignez le pays du réseau et l'estimation d'énergie quotidienne de chaque runtime local dans Fournisseurs.",
  "Open Providers": "Ouvrir Fournisseurs",
  "Runtime name": "Nom du runtime",
  "Grid": "Réseau",
  "Energy per day": "Énergie par jour",
  "Intensity": "Intensité",
  "CO₂e per day": "CO₂e par jour",
  "Tokens": "Tokens",
  "Custom runtime": "Runtime personnalisé",
  "From {date}": "D'après le {date}",
  "No runtime is configured for carbon accounting yet. Add a country and a daily energy estimate to a local or personal-cluster runtime.":
    "Aucun runtime n'est encore configuré pour la comptabilité carbone. Ajoutez un pays et une estimation d'énergie quotidienne à un runtime local ou de cluster personnel.",
  "{count} providers without a grid estimate": "{count} fournisseurs sans estimation de réseau",
  "Cloud provider: no grid data available.": "Fournisseur cloud : aucune donnée de réseau disponible.",
  "Country missing.": "Pays manquant.",
  "Daily energy estimate missing.": "Estimation d'énergie quotidienne manquante.",

  // Grid snapshot
  "European grid snapshot": "Instantané des réseaux européens",
  "Latest saved day: {date}. Production mix, weighted by lifecycle emission factors.":
    "Dernier jour enregistré : {date}. Mix de production pondéré par les facteurs d'émission sur cycle de vie.",
  "Production mix, weighted by lifecycle emission factors.":
    "Mix de production pondéré par les facteurs d'émission sur cycle de vie.",
  "No data": "Aucune donnée",
  "No saved mix": "Aucun mix enregistré",
  "in use": "utilisé",
  "Source: Energy-Charts production data. Intensity is a production-mix estimate: imports, exports and storage are excluded, and the factors are indicative lifecycle medians.":
    "Source : données de production Energy-Charts. L'intensité est une estimation du mix de production : les imports, exports et le stockage sont exclus, et les facteurs sont des médianes indicatives sur cycle de vie.",

  // Account editor
  "Carbon accounting": "Comptabilité carbone",
  "Cloud providers have no grid data. For a runtime you host, MultiVibe multiplies the grid intensity of its country by the energy it draws per day.":
    "Les fournisseurs cloud ne publient pas de données de réseau. Pour un runtime que vous hébergez, MultiVibe multiplie l'intensité du réseau de son pays par l'énergie qu'il consomme chaque jour.",
  "Grid country": "Pays du réseau",
  "Energy per day (kWh)": "Énergie par jour (kWh)",
  "For example 9": "Par exemple 9",
  "Energy input": "Source de l'énergie",
  "Fixed daily estimate": "Estimation journalière fixe",
  "Measured per 1k tokens": "Mesuré par 1k tokens",
  "Energy the runtime draws in a day, whether or not it is busy.":
    "Énergie consommée par le runtime sur une journée, qu'il soit sollicité ou non.",
  "Wh per 1k tokens": "Wh par 1k tokens",
  "For example 1.03": "Par exemple 1,03",
  "Measured energy per 1k tokens served; the day is then computed from real usage.":
    "Énergie mesurée par 1k tokens servis ; la journée est alors calculée à partir de l'usage réel.",
  "Energy basis": "Base énergie",
  "Measured": "Mesuré",
  "Estimate": "Estimation",
  "{country} · {energy} Wh/1k tok": "{country} · {energy} Wh/1k tok",
  "Carbon accounting: grid country and daily energy estimate":
    "Comptabilité carbone : pays du réseau et estimation d'énergie quotidienne",
  "{country} · {energy} kWh/day": "{country} · {energy} kWh/jour",

  // Provider comparison (weekly recap)
  "Provider comparison": "Comparaison de fournisseurs",
  "Optional. Describe the provider each model could have run on instead; the weekly recap then shows what your members' tokens would have emitted there.":
    "Facultatif. Décrivez le fournisseur sur lequel chaque modèle aurait pu tourner ; le récapitulatif hebdomadaire indique alors ce que les jetons de vos membres y auraient émis.",
  "Save comparison": "Enregistrer la comparaison",
  "Comparison saved. It applies to the next weekly recap.":
    "Comparaison enregistrée. Elle s'appliquera au prochain récapitulatif hebdomadaire.",
  "The comparison could not be saved.": "La comparaison n'a pas pu être enregistrée.",
  "Reference provider": "Fournisseur de référence",
  "OpenAI GPT-5.5 (US grid)": "OpenAI GPT-5.5 (réseau américain)",
  "Its grid": "Son réseau",
  "Add reference provider": "Ajouter un fournisseur de référence",
  "Model equivalents": "Équivalents de modèles",
  "Each served model points at a reference provider; tokens of unmapped models are not compared.":
    "Chaque modèle servi pointe vers un fournisseur de référence ; les jetons des modèles non associés ne sont pas comparés.",
  "Choose a model": "Choisir un modèle",
  "Choose a provider": "Choisir un fournisseur",
  "Map model": "Associer le modèle",

  // Country names
  "Austria": "Autriche",
  "Bosnia and Herzegovina": "Bosnie-Herzégovine",
  "Belgium": "Belgique",
  "Bulgaria": "Bulgarie",
  "Switzerland": "Suisse",
  "Cyprus": "Chypre",
  "Czechia": "Tchéquie",
  "Germany": "Allemagne",
  "Denmark": "Danemark",
  "Estonia": "Estonie",
  "Spain": "Espagne",
  "Finland": "Finlande",
  "France": "France",
  "Georgia": "Géorgie",
  "Greece": "Grèce",
  "Croatia": "Croatie",
  "Hungary": "Hongrie",
  "Ireland": "Irlande",
  "Italy": "Italie",
  "Lithuania": "Lituanie",
  "Luxembourg": "Luxembourg",
  "Latvia": "Lettonie",
  "Moldova": "Moldavie",
  "Montenegro": "Monténégro",
  "North Macedonia": "Macédoine du Nord",
  "Netherlands": "Pays-Bas",
  "Norway": "Norvège",
  "Poland": "Pologne",
  "Portugal": "Portugal",
  "Romania": "Roumanie",
  "Serbia": "Serbie",
  "Sweden": "Suède",
  "Slovenia": "Slovénie",
  "Slovakia": "Slovaquie",
  "Ukraine": "Ukraine",
  "United Kingdom": "Royaume-Uni",
  "Kosovo": "Kosovo",
};

export default catalog;
