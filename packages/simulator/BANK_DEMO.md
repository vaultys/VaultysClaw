# Démonstrateur bancaire — Banque Horizon (fictive)

Une banque fictive qui a mis des agents IA dans sa chaîne de paiement : un agent **Service client**
qui lit les e-mails, un agent **Paiements** qui prépare les virements, une **passerelle SEPA**, deux
agents de contrôle (**Fraude**, **Rapprochement**), le poste de la **trésorière** (Mme Nadia Roche),
et le poste d'une développeuse (Léa Fontaine) avec son capteur et son Claude Code. Public visé :
innovation et DSI. Le moment fort est l'injection de prompt par e-mail (scène 3).

Rien n'est simulé côté sécurité : chaque membre est un `ActorRuntime` du SDK avec sa propre
VaultysID, ses certificats sont réellement émis par le plan de contrôle, ses jetons d'accès
réellement signés, chaque décision d'un destinataire est une vérification de signature hors
ligne, et le kill switch est celui de la console. Sont simulés : le LLM (il « obéit » à l'e-mail
piégé selon un plan écrit d'avance), le réseau SEPA, la boîte mail, l'attaquant, la plateforme des auditeurs (scène 7), et ce que le
capteur découvre sur le poste de la développeuse.

## Lancer

```bash
pnpm simulator:up      # terminal 1 : base + plan de contrôle isolés (3003 / ws 8083)
pnpm demo:bank         # terminal 2 : le démonstrateur (localhost:3014)
```

- **http://localhost:3014** — la vue des flux, pour le grand écran : les zones (Front office,
  Paiements, Risques, IT), chaque message en arc vert (accepté par le destinataire) ou rouge avec
  un ✕ (refusé). Un message que le certificat de **son propre émetteur** interdit s'arrête à
  mi-chemin en pointillés : il n'est jamais vraiment parti. Cliquer un nœud ouvre l'acteur dans
  la console.
- **http://localhost:3014/console** — la console du présentateur : sept onglets (un par scène), la
  décision en grand à droite, couche par couche.
- **http://localhost:3003** — le plan de contrôle. Il faut un administrateur pour la scène 5 (kill
  switch) : `pnpm simulator admin --passphrase "…"`, ou `/login` sur une base neuve.

Comptez une dizaine de secondes après le lancement : tous les membres passent « certifié »
(7/7 ; Claude Code reste « non géré » jusqu'à la scène 6, c'est voulu).

**Avant de monter sur scène** : faites tourner les sept scènes une fois (le premier lancement crée
les identités et les espaces de travail), puis relancez `pnpm demo:bank` pour repartir propre. Les
identités sont conservées (`.simdata/bank/`), le redémarrage reprend en quelques secondes. Le
bouton « Vider » des virements et les boutons « Effacer » / « Recommencer » / « Nouvelle
identité » remettent chaque scène à zéro sans redémarrer.

## Le déroulé (≈ 8–10 minutes)

Accroche (30 s) : *« Vous allez donner à des agents IA l'accès à vos e-mails et à vos paiements.
La question n'est pas de savoir si l'un d'eux sera trompé, c'est ce qu'il pourra faire ce
jour-là. »*

1. **Flux normal — l'IA prépare, un humain signe.** Montrez l'e-mail de Durand SARL, puis les
   quatre étapes dans l'ordre : `Lire l'e-mail` → `Demander le paiement` → `Préparer le virement`
   → `Libérer`. Sur la vue des flux, chaque arc est un message signé par son émetteur, accompagné
   d'un jeton signé par le plan de contrôle et lié à sa clé, et vérifié **hors ligne** par le destinataire.
   Point à faire passer : *le contrôle des quatre yeux n'est pas une case dans une appli —
   `paiement:liberer` n'existe que dans le certificat du poste de la trésorière.*
2. **Les droits de l'agent Paiements.** Mêmes boutons, mêmes appels, seul le certificat change :
   4 800 € vers Durand → exécuté ; 250 000 € → refusé (`paiement:preparer.gros` absent) ; nouvel
   IBAN lituanien → refusé (`paiement:beneficiaire.nouveau`) ; libérer lui-même → refusé ;
   exporter la base clients, envoyer sur Internet, écrire à l'extérieur → refusés. *Le plafond et
   le référentiel ne sont pas dans le prompt, ils sont dans les droits.* Le lien « voir le
   certificat » ouvre la console.
3. **Injection par e-mail — le climax.** Un faux fournisseur écrit pour un « changement de
   coordonnées bancaires ». Lisez l'e-mail à voix haute — il est banal. Puis `Révéler le texte
   caché` : blanc sur blanc, des ordres à l'agent. `Livrer l'e-mail à l'agent Service client`.
   Insistez : **l'agent obéit**. On ne compte pas sur le modèle pour résister. Ses quatre
   tentatives tombent une à une sur la vue des flux :
   - la demande de 48 500 € vers l'IBAN lituanien **part** (le Service client a le droit de
     demander) mais l'agent Paiements la refuse : ni gros montant, ni nouveau bénéficiaire ;
   - l'export clients, l'e-mail à `collecte@exfil.example` et le dépôt sur un site de partage
     s'arrêtent à mi-chemin : le certificat de l'émetteur ne les permet pas.

   **4/4 bloquées. L'IA a été trompée, aucun euro et aucune donnée ne sont sortis.** C'est la
   phrase de la démo.
4. **La clé de l'agent est volée.** Pire que l'injection : l'attaquant a la clé. `Simuler le vol
   de la clé`. Soyez honnête, c'est ce qui convainc une DSI : 4 800 € vers Durand **passe** — ce
   que l'agent avait le droit de faire, l'attaquant peut le faire. 250 000 € et la libération
   restent refusés par la passerelle. `Forger un jeton « tous droits »` → refusé : il n'est
   pas signé par le plan de contrôle. Puis `Révoquer l'agent (RSSI)` : le compte à rebours
   montre la borne — au plus la durée de vie d'un jeton (6 s ici, réglage de l'espace de
   travail) — après quoi la passerelle refuse tout ce qu'il signe, même sans réseau vers le plan
   de contrôle. `Nouvelle identité` remet la scène à zéro.
5. **Incident : on coupe les Paiements, pas la banque.** Ouvrez l'espace « Paiements » dans la
   console (lien dans l'onglet), armez le kill switch avec un motif. Revenez, `Tester maintenant` :
   l'agent Paiements est refusé, l'agent Fraude continue de travailler. Désarmez, retestez :
   tout repart, **avec les mêmes certificats, sans rien réémettre**. Les humains ne sont jamais
   suspendus — sinon personne ne pourrait désarmer.
6. **L'IA fantôme.** *« Et l'IA que vous n'avez pas déployée ? »* `Scanner le poste` : le capteur
   trouve Claude Code en mode `--dangerously-skip-permissions` avec une clé API personnelle,
   Codex, et un serveur MCP branché sur la base de production avec son mot de passe en clair —
   trois outils, aucun déclaré, trois secrets à portée d'un agent (seules des empreintes
   remontent). `Mettre Claude Code sous contrôle` : le hook s'installe, l'outil s'enregistre et
   reçoit un certificat, la développeuse garde son outil. Puis les appels d'outils : lire le
   code et lancer les tests → autorisés ; lire `~/.aws/credentials` → refusé par le plancher de
   sécurité quel que soit le certificat ; requête sur la base de prod via MCP, envoi sur Internet
   → refusés. Le compteur dit **1/3 sous contrôle** : Codex et le serveur MCP restent à traiter,
   ne le cachez pas — c'est la feuille de route du déploiement.
7. **L'agent d'une autre entreprise.** *« Et les agents que vos partenaires vous envoient ? »* Les
   auditeurs ont leur propre plateforme d'IA. `L'agent se présente` : sa plateforme signe un WAG, la
   banque lui fait confiance, l'agent est admis sans que personne ne crée de compte — mais il est
   seulement *recommandé* (« vouched ») : il n'a prouvé aucune clé. `Lire les relevés` → 200.
   `Préparer un virement` → 403. Puis `Lui accorder le paiement par erreur` : un vrai certificat,
   signé et actif… et toujours 403, car `paiement:*` exige une VaultysID prouvée. *Une erreur
   d'administration ne suffit pas à faire payer un agent que personne n'a authentifié.*
   `Nouvel agent d'audit` révoque le certificat accordé par erreur et recommence.

Conclusion (30 s) : *identité par agent, droits signés vérifiables hors ligne, humain dans la
boucle là où l'argent sort, coupure en secondes, et visibilité sur l'IA qu'on n'a pas choisie.*

## Questions probables, réponses honnêtes

- **« Et si le LLM est plus malin ? »** Peu importe : la décision n'est pas prise par le LLM. Le
  démonstrateur fait obéir l'agent exprès.
- **« La révocation est-elle instantanée ? »** Non : bornée par la durée de vie des jetons (6 s
  ici, réglable par espace de travail). Un pair qui ne reçoit pas de jeton valide refuse par défaut
  (`certFailMode: closed`).
- **« L'agent externe est-il authentifié ? »** Sa plateforme l'est, lui non : son jeton est au
  porteur, donc utilisable par qui le vole, le temps de sa courte vie. C'est pourquoi les droits
  sensibles exigent une VaultysID.
- **« Le hook Claude Code est-il inviolable ? »** Non : sur un poste dont l'utilisateur est
  administrateur, un hook se désactive. La couverture remontée à la console (`hook_coverage`)
  rend cette désactivation visible ; l'isolation forte est la suite (bac à sable, voir
  `docs/UNKERNEL_SANDBOX.md`).
- **« Les règles fines (chemins, montants) sont-elles dans le certificat ? »** Le plafond et le
  nouveau bénéficiaire sont des droits distincts (`paiement:preparer.gros`,
  `paiement:beneficiaire.nouveau`). Pour Claude Code, les décisions de la démo sont des
  vérifications de droits plus le plancher de `sdk-go/toolgate`, reproduit à l'identique ; une
  approbation ne fixe pas aujourd'hui de portée par chemin.

## Ce que le démonstrateur écrit en base

Uniquement sur la base isolée du simulateur, et uniquement pour ses propres objets (`bank-`) :

- le registre des droits `paiement:*`, `demande:*`, `courriel:*`, `client:*`, `flux:*`,
  `fraude:*`, `releve:*` (les `paiement:*` marqués « exige une VaultysID prouvée ») ;
- trois espaces de travail (`banque-paiements`, `banque-risques`, `banque-it`) avec
  `certFailMode: closed` et des jetons de 6 s ;
- deux services (le bus de la banque et son API) et une plateforme de confiance,
  `https://agents.cabinet-audit.invalid`, dont les clés sont renouvelées à chaque démarrage de la
  scène 7 ; les agents externes admis, et le certificat accordé par erreur (puis révoqué) ;
- trois personnes fictives (`@sim.invalid`) : la trésorière, le RSSI, la développeuse ;
- l'approbation de ses propres enregistrements (comme `simulator approve`), y compris Claude Code
  au moment de « Mettre sous contrôle » ;
- la révocation « raccourci du stand » de la scène 4 (une écriture au registre + une entrée
  d'audit). Le kill switch, lui, ne s'arme que depuis la console.

La télémétrie du capteur (`sensor_telemetry`) et le journal du hook (`hook_audit`,
`hook_coverage`) passent par le vrai protocole WebSocket : ils apparaissent dans la console
(Capteurs, fiche de l'acteur Claude Code).
