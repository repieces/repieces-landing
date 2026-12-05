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
