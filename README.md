# Repieces — page d'attente

**En ligne : https://repieces.fr** (www.repieces.fr et repieces.com y redirigent).

## Où est quoi

- **Code** : ce dépôt. Tout commit sur `main` est mis en ligne par Vercel en quelques secondes.
- **Hébergement** : Vercel, équipe « Repieces », projet `repieces-landing` (plan Hobby).
- **Base de données** : Supabase, projet `repieces-prod` (eu-west-1). Le formulaire écrit dans la table `public.leads` (insertion seule pour les visiteurs, lecture réservée à l'admin).
- **DNS + e-mail** : Hostinger (compte Espace Auto 92). A `@` → Vercel, CNAME `www` → Vercel, MX/SPF/DKIM Hostinger.
- **Boîte** : contact@repieces.fr (+ alias privacy@, pros@).

## Fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | La page (HTML/CSS/JS, sans framework). |
| `api/lead-notify.js` | Reçoit le déclencheur Supabase `on_lead_insert` et envoie un e-mail via SMTP Hostinger. |
| `api/keepalive.js` | Appelé chaque jour par le cron (`vercel.json`) pour que le projet Supabase gratuit ne soit pas mis en pause. |
| `vercel.json` | Cron quotidien + en-têtes de sécurité. |
| `package.json` | Dépendance `nodemailer`. |

## Variables d'environnement (Vercel → Settings → Environment Variables)

| Variable | Valeur |
|---|---|
| `LEAD_SECRET` | Secret partagé avec le déclencheur Supabase (même valeur des deux côtés). |
| `SMTP_USER` | `contact@repieces.fr` |
| `SMTP_PASS` | Mot de passe de la boîte contact@repieces.fr (à saisir à la main, jamais dans le code). |
| `SMTP_HOST` / `SMTP_PORT` | `smtp.hostinger.com` / `465` |
| `NOTIFY_TO` | Destinataires des notifications, séparés par des virgules. |

## Voir les inscriptions

Supabase → Table Editor → `leads`, ou dans le SQL Editor :

```sql
select created_at, profil, nom, email, tel, ville, type, plaque, message
from public.leads order by created_at desc;
```

## Modifier la page

GitHub → `index.html` → crayon « Edit » → « Commit changes ». Vercel redéploie tout seul.

## Application (app.repieces.fr)

- `app/index.html` : l'application complète (une seule page). Servie sur https://app.repieces.fr (routage dans `vercel.json`) et https://repieces.fr/app/.
- **`app/index.html` est la seule source de l'appli** : on le modifie directement (il n'y a plus de dossier `app-src/` ni de `build-app.sh`, perdus avec une ancienne session Claude ; décision du 12/12/2026). Garder les changements petits et ciblés, plusieurs chantiers touchent ce fichier.
- Schéma de la base : il n'y a pas de fichiers `supabase/*.sql` dans le dépôt ; la référence est la base `repieces-prod` elle-même.
- Base : Supabase projet `repieces-prod` (tables `comptes`, `annonces`, `commandes`… en JSON, RLS activée). Comptes admin : contact@repieces.fr et espaceauto92000@gmail.com.
- E-mails d'authentification (code à chiffres) : `api/auth-email.js` (hook Supabase « Send Email »).

## Paiements Stripe (`api/stripe/*`, outils dans `lib/common.js`)

| Fonction | Rôle |
|---|---|
| `checkout.js` | Crée la commande (statut `attente_paiement`) et la session Stripe Checkout ; prix recalculés côté serveur. |
| `webhook.js` | Reçoit les événements Stripe : commande payée (+ stock, e-mails acheteur/vendeur), expiration, remboursement, statut du compte vendeur. |
| `connect.js` | Compte Stripe Express du vendeur (inscription, statut, tableau de bord) pour recevoir ses virements. |
| `release.js` | Libère les fonds au vendeur (réception confirmée, code de retrait, ou admin) : Stripe Transfer, commission déduite. |
| `refund.js` | Rembourse l'acheteur (admin) et annule le virement vendeur si déjà fait. |

Variables Vercel supplémentaires : `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` (endpoint Stripe → https://repieces.fr/api/stripe/webhook), `SUPABASE_SERVICE_KEY` (clé secrète Supabase, jamais côté client).
Ouverture des paiements : Admin → Réglages → « Paiements ouverts ». Avant le lancement : passer les clés Stripe en mode live et recréer le webhook en live.
`SUPABASE_SERVICE_KEY` doit être la clé **secrète** `sb_secret_…` (Supabase → Settings → API Keys, icône copier), pas la clé legacy JWT.

## Livraison Boxtal (api/boxtal.js)

- Points relais Mondial Relay réels au paiement : `POST /api/boxtal {action:'relais', cp}`.
- Étiquette : bouton « Étiquette » du vendeur sur une commande payée → `POST /api/boxtal {action:'label', orderId}` (offres MONR-CpourToi / POFR-ColissimoAccess). Envois facturés par Boxtal : activé par `BOXTAL_LABELS=on`. Le compte Boxtal doit être en paiement différé par prélèvement.
- Webhooks Boxtal (DOCUMENT_CREATED, TRACKING_CHANGED) → `/api/boxtal?route=webhook`, abonnés via `{action:'subscribe'}` (admin), secret dérivé de `BOXTAL_SECRET_KEY`. L'étiquette PDF est envoyée au vendeur par e-mail, le suivi passe la commande en `expediee`.
- Variables : `BOXTAL_ACCESS_KEY`, `BOXTAL_SECRET_KEY` (application « Repieces » API v3 sur developer.boxtal.com), `BOXTAL_LABELS`, `BOXTAL_ENV` (optionnel, `test` = api.boxtal.build).

## API Pro v1 (api/pro.js)

`https://repieces.fr/api/v1/{me,stock,search,orders,key}` — clé par magasin (Espace Pro → Intégrations), webhook `sale.created` signé. Spécification complète : document « API Repieces v1 — intégration Autodecision ».

## Recherche par plaque (api/vehicule.js)

`POST /api/vehicule {plaque}` → véhicule (marque, modèle, motorisation, VIN masqué, KType, CNIT) via RegCheck / immatriculationapi.com (0,15 £ la recherche). Cache permanent dans la table `vehicules` (accès serveur uniquement) : une plaque n'est payée qu'une fois. Limite : 5 nouvelles recherches/jour/IP sans compte, 30 avec compte, illimité admin. Variable : `REGCHECK_USERNAME`. Plaque de test gratuite : EG-258-MA.

## Assistant IA (api/assistant.js)

Chat « Une question ? » de l'app → `POST /api/assistant {messages, context}` → Claude Haiku (`claude-haiku-5-5`, 450 tokens max). Consignes fixées côté serveur, contexte de l'app traité comme données. Limite : 20 questions/jour/IP sans compte, 80 avec compte, illimité admin (compteurs dans la table `vehicules`). Variables : `ANTHROPIC_API_KEY`, `ASSISTANT_MODEL` (optionnel).

NB : le plan Vercel Hobby limite à 12 fonctions ; on y est (auth-email, keepalive, lead-notify, stripe ×5, pro, boxtal, vehicule, assistant). Toute nouvelle route doit être regroupée dans une fonction existante ou attendre le passage en Pro.


<!-- Stripe live activé le 2026-12-05 -->
