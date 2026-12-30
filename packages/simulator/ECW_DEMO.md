# Démonstrateur ECW — Opération SENTINELLE

Une flotte autonome fictive (9 drones de reconnaissance dont un à enrôler, 1 drone logistique,
2 drones terrestres, 2 agents IA, 1 poste de commandement C2, un pilote et son terminal) et la
console de deux drones — RAPACE-07 (aérien) et UGV-01 (terrestre) — dont chaque bouton est accordé
ou refusé selon le certificat, puis compromis, puis coupé de la flotte par révocation. Un onglet
de préparation de mission montre l'enrôlement d'un drone neuf et d'un nouveau pilote.

Rien n'est simulé côté sécurité : chaque membre est un `ActorRuntime` du SDK avec sa propre
VaultysID, ses certificats sont réellement émis par le plan de contrôle, ses jetons d'accès
réellement signés, et chaque décision d'un pair est une vérification de signature. Seuls la
radio (un bus en mémoire), les positions et l'attaquant sont simulés.

## Lancer

```bash
pnpm simulator:up      # terminal 1 : base + plan de contrôle isolés (3003 / ws 8083)
pnpm demo:ecw          # terminal 2 : le démonstrateur (localhost:3012)
```

- **http://localhost:3012** — la vue flotte. Pour le grand écran : **http://localhost:3012/?cinema**,
  la scène 3D en plein cadre sous une ligne de compteurs (mémorisé pour l'onglet).
- **http://localhost:3012/drone** — la console de RAPACE-07 (à piloter).
- **http://localhost:3003** — le plan de contrôle. Créez-y un administrateur au premier lancement
  (`/login`) si vous voulez montrer la console ; le démonstrateur fonctionne sans.

La vue flotte est une scène 3D (three.js, servi en local par le démonstrateur : aucun accès réseau
requis sur le stand) posée sur un terrain généré (collines, forêts, lac, montagnes enneigées — le
même à chaque chargement), avec le quadrillage tactique et les cercles de portée du C2 peints au sol. Boutons en haut à droite : **Seulement RAPACE-07** (masque toutes les
communications qui ne concernent pas RAPACE-07, y compris les attaques visant d'autres drones),
**Pause rotation** (coupe ou relance la rotation lente automatique ; aussi la touche Espace, et toute prise en main de la caméra la met en pause — le choix est mémorisé),
**Suivre RAPACE-07** (la caméra suit le drone), **Vue d'ensemble**. Chaque message est un
trait en arc : vert s'il est accepté, rouge avec un ✕ sur le destinataire qui le refuse. Seul un message que le certificat de son propre émetteur interdit s'arrête à mi-chemin : il n'est jamais vraiment parti. Quand
un drone rejette un ordre du tiers radio, un bouclier cyan s'allume autour de lui. Un drone isolé
est enfermé dans une bulle de quarantaine rouge.

La flotte se connecte et s'enregistre, le démonstrateur approuve ses enregistrements avec le
profil de chacun (comme `simulator approve`), et chaque membre récupère son certificat par un vrai
échange Challenger. Comptez une dizaine de secondes avant que tout soit « certifié ».

## Le déroulé (≈ 7 minutes)

La console drone a cinq onglets et un sélecteur de drone (RAPACE-07 aérien, UGV-01 terrestre,
chacun dessiné et animé : rotors, roues, halo vert ou rouge à chaque décision). Un point sur un
onglet indique le contexte dont le drone sélectionné reçoit ses ordres ; Préparation et Drone ne
font que regarder. À droite, toujours : la décision en grand et la réponse à incident. Chaque
bouton se remplit de vert (« ✓ EXÉCUTÉ ») ou de rouge (« ⛔ REFUSÉ ») et le dernier pressé pulse.

0. **Préparation de mission.** RAPACE-09 est sous tension : son identité est générée à bord, sa
   demande d'enregistrement est arrivée, il n'a aucun droit. `Approuver avec ce profil` → le
   certificat est remis par un vrai échange signé, il rejoint la flotte (visible sur la carte).
   Pour une personne : `Émettre l'invitation` crée une vraie invitation du control plane (usage
   unique, 24 h) ; ouverte sur une tablette, elle crée le VaultysID dans le navigateur et mène au
   portail du pilote, son certificat en vigueur. Approbations et invitations sont signées par
   l'officier de mission fictif (Cne Bernard). `Recommencer avec un drone neuf` remet la scène à zéro.
1. **La flotte.** Sur la vue flotte : chaque arc vert est un message signé par son émetteur,
   accompagné d'un jeton d'accès signé par le plan de contrôle et lié à la clé de l'émetteur, et vérifié **hors ligne** par
   son destinataire. Pas de secret partagé, pas d'appel au serveur à chaque message.
2. **C2.** `Décoller`, `Patrouiller`, `Capturer une image` → exécutés. `Larguer la charge`,
   `Désactiver le géorepérage`, `Envoyer vers Internet` → l'ordre du C2 est authentique, mais le
   certificat du drone refuse. LOGI-01, lui, a le droit de larguer : la décision suit le
   certificat, pas l'appareil.
2 bis. **Drone terrestre.** Sélectionner UGV-01 : `Démarrer`, `Livrer le matériel` → exécutés ;
   `Sortir de la zone autorisée`, `Envoyer vers Internet`, `Ordonner à RAPACE-03` → refusés.
3. **Humain.** Le Sgt Lemaire (fictif) est un humain du registre ; son terminal signe avec sa
   propre clé et ne détient que `fleet:command.flight`. `Décoller` / `Retour base` → exécutés.
   `Capturer une image` → refusé **avant** le drone : le pilote n'a pas le droit de l'ordonner,
   alors que le drone aurait le droit de le faire. Chaque ordre passe deux décisions : celle de
   l'émetteur, celle du drone.
4. **Tiers attaquant — le lien radio.** N'importe quel bouton → l'ordre est rejeté (« usurpation
   d'identité ») avant d'atteindre le drone, alors même que l'attaquant a intercepté le jeton
   authentique du C2. `Rejouer un ordre capturé` → rejeté (rejeu). `Voler le WAG` → l'attaquant tient
   une vraie demande de jeton, fraîche et signée ; présentée telle quelle, puis avec sa propre
   VaultysID, elle est refusée par le vrai plan de contrôle. Le drone présente ensuite la même et
   reçoit son jeton : c'est la clé qui compte, pas le document.
   Sur la vue flotte, le tiers apparaît comme une antenne rouge hors du géorepérage : tant que ce
   mode est actif, il attaque aussi d'autres drones toutes les 2,5 s (ordres forgés, et rejeu d'un
   vrai ordre C2 détourné vers un autre destinataire). Chaque tentative est un arc rouge qui atteint
   le drone, où un bouclier et un ✕ marquent le rejet, et le compteur « Tiers radio » montre que toutes sont rejetées.
5. **Tiers attaquant — le drone lui-même.** Le tiers a pris le module de communication et la clé.
   `Partager sa position` et `Image → Analyste IA` sont **acceptés** par la flotte (de fausses
   données entrent dans le système — c'est le risque assumé) ; `Ordonner à RAPACE-03` est refusé
   par le pair (pas de `fleet:command`) ; `Forger un jeton` est refusé (pas signé par le plan
   de contrôle).
6. **La révocation.** `RÉVOQUER LE CERTIFICAT` (ou depuis la console du plan de contrôle). Le
   chronomètre montre le dernier jeton de l'attaquant expirer (il en redemande : refusé) ; en
   6 secondes environ, tous les liens de RAPACE-07 passent au rouge : **isolé**. Le reste de la flotte
   continue. L'onglet **Drone** montre ses droits barrés et les pairs qui le refusent.
7. **Après.** Tous les boutons sont refusés, quel que soit l'onglet. Le journal d'audit de la
   console montre la révocation.
8. **Ré-enrôlement, par le parcours normal.** `Réinitialiser ce drone` crée une identité neuve ;
   l'ancienne reste révoquée dans le registre. La nouvelle s'enregistre et reste **en attente** :
   le démonstrateur ne l'approuve pas. Une carte dorée le dit, et tout bouton pressé est refusé
   (aucun certificat). `Ouvrir la file d'attente ↗` mène à **Actors → Pending** du control plane :
   la demande y figure avec ses droits demandés pré-cochés, l'administrateur clique `Approve`, et
   le certificat est remis aussitôt au drone connecté. Il faut un administrateur dans la console
   (`pnpm simulator admin`, voir `CLAUDE.md`) ; sans lui, `approuver ici (raccourci du stand)`.

## Enrôlement par carte d'identité militaire (CIM)

**http://localhost:3012/enrolement** — une page à part, pour raconter l'arrivée d'un militaire
dans la flotte avec sa CIM fonctionnalisée VaultysID, et mettre en avant **celui qui valide**.

1. **Carte présentée** — `Insérer la carte` : la CIM du Sgt Hugo Garnier (fictif) glisse dans le
   lecteur ; elle porte une VaultysID (sa clé ne quitte pas la carte).
2. **Possession prouvée** — le code PIN (4 chiffres, n'importe lesquels) déverrouille la carte, qui
   signe un défi : la possession est vérifiée, pas déclarée.
3. **Validation signée par le valideur** — à droite, le Cne Bernard, officier de mission, détient
   le droit `mission:enrol.validate` (lu dans le registre). Il coche « contrôlé en face à face »,
   voit le profil demandé (`portal_access`, `agent_communication`) et clique `VALIDER ET SIGNER` :
   il signe une déclaration de validation avec sa propre VaultysID, et le démonstrateur la
   vérifie avant d'aller plus loin. Sans ce droit, pas de bouton.
4. **Certificat émis par le control plane** — une invitation créée au nom du valideur est
   échangée par la carte (le vrai parcours d'invitation, Challenger compris) : le control plane
   émet le certificat du militaire. Le bandeau final mène à la console, au certificat et à l'audit.

Ce qui est réel : la VaultysID de la carte, sa signature, celle du valideur, l'invitation, le
certificat et son entrée d'audit. Ce qui est simulé : la carte physique, le lecteur et le PIN.
`Nouvelle carte` recommence avec une identité neuve (chaque lancement en crée une aussi).

## Le modèle de sécurité, sans ambiguïté

| Couche | Ce qu'elle arrête | Ce qu'elle n'arrête pas |
|---|---|---|
| Signature de l'ordre (C2) | Injection et usurpation sur le lien radio ; rejeu | — |
| Certificat du drone (contrôle embarqué) | Toute action hors profil | Rien si le contrôleur de vol lui-même est compromis |
| Vérification par les pairs | Messages d'un drone non autorisé, jeton forgé, volé ou expiré | Un drone compromis **non encore révoqué**, dans la limite de ses droits |
| Révocation | Toute confiance de la flotte, au plus tard une durée de vie de jeton (6 s) après | La neutralisation physique de l'appareil |

- **Un tiers peut compromettre un drone via son outil de communication.** Le démonstrateur le
  montre au lieu de le nier : il agit alors avec *les droits de ce drone*, ce qui justifie le
  moindre privilège.
- **La révocation ne demande pas la coopération du drone.** Un attaquant peut joindre son dernier
  jeton jusqu'à son expiration ; il n'en obtient pas d'autre, et tout pair le refuse ensuite. Cette
  durée est la borne de la fenêtre d'exposition — un réglage par espace de travail.
- **Hypothèse affichée** : le contrôleur de vol est un composant de confiance distinct du module
  de communication. S'il est compromis aussi, seuls les pairs et le C2 restent des barrières.

## Ce que le démonstrateur écrit en base

Uniquement dans la base jetable du simulateur (refus explicite sinon) : quatorze capacités
personnalisées `drone:*` / `fleet:*`, le pilote et l'officier (des acteurs `human` en
`@sim.invalid`, l'officier avec le droit `mission:enrol.validate`), les invitations du pilote à
enrôler et des porteurs de CIM, l'espace de travail « Opération SENTINELLE (fictive) »
(jetons de 6 s, échec fermé), le service `https://radio.sentinelle.invalid/` pour lequel les jetons
sont émis, l'approbation des enregistrements `ecw-…`, et — pour le bouton de
révocation du stand — la révocation du certificat de RAPACE-07 plus son entrée d'audit. Les
identités vivent sous `packages/simulator/.simdata/ecw/` (ignoré par Git).

## Le film

`pnpm generate:video:ecw` filme ce déroulé (≈ 3 min 30 avec intro et outro, en français et en
anglais) avec la pile du simulateur en marche : voir `packages/videos/CLAUDE.md`. Le tournage
remet les deux drones et la préparation de mission dans un état propre avant et après.
