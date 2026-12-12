# Tests automatiques

`npm test` : aucun accès réseau. Base Supabase en mémoire, Stripe, Boxtal et e-mails simulés (`test/fakes.js`).
Rien ne touche la production. Lancés aussi par GitHub Actions sur chaque pull request (`.github/workflows/tests.yml`).

| Fichier | Ce qui est vérifié |
|---|---|
| `paiement.test.js` | webhook Stripe en double ou rejoué, signature invalide, double achat du dernier exemplaire (remboursement auto), session expirée, réception en double clic, code de retrait (5 essais), contestation bancaire, remboursement partiel, libération J+3, rappel J+3, annulation J+5, litige et interrupteurs admin, secret des tâches planifiées |
| `checkout.test.js` | prix recalculés côté serveur (le client ne fixe aucun montant), port au poids + marge, protection acheteur, commission 8 % / 5 %, réservation 31 min du dernier exemplaire, deux paiements simultanés, refus (propre pièce, pro seulement, encombrant, > 20 kg, retrait chez un particulier, paiements fermés, compte suspendu) |
| `acces.test.js` | remboursement et marge réservés à l'admin « finance », double authentification admin, remboursement en double clic, collaborateurs sans accès à l'argent, rôles (gestion / vendeur / expédition), invitation non acceptée ou membre retiré, gestion d'équipe, clé API Pro limitée à son magasin, notifications au nom d'un autre |
| `boxtal.test.js` | une seule étiquette (webhook en double, double clic du vendeur), étiquette réservée au vendeur / collaborateur « expédition », webhook Boxtal signé, date de livraison figée |
| `baisse.test.js` | −10 % / 15 jours, plancher obligatoire et jamais franchi, baisse suspendue, tâche quotidienne lancée deux fois, alertes envoyées une fois |
| `poids.test.js` | poids déclaré, paliers du port, bornes, marge, colis de plusieurs pièces |
| `registre.test.js` | registre des demandes non satisfaites (rapprochement, anonymat, satisfaction à la commande) |
| `autoprecision.test.js` | lecture AutoPrécision / TecDoc |
| `multiboites.test.js` | photo d'étagère : numéros au feutre, homologations et EAN écartés, réponse IA illisible |

## Non couvert (dépend de la base, hors dépôt)

Les règles RLS et les déclencheurs « guard » de Supabase (`supabase/*.sql`) ne sont pas dans le dépôt. Ces cas ne peuvent donc pas être testés ici :

- lecture ou modification **directe** depuis l'appli (clé publique Supabase) d'une commande, d'une annonce, d'un message ou d'un compte d'un autre utilisateur ;
- champs sensibles figés par les « guard » (statut de commande, montants, vendeur, `stripeAccountId`, rôle admin) quand l'appli écrit elle-même dans la base ;
- droits des collaborateurs appliqués par `team_can()` côté base ;
- lecture des vues publiques `comptes_public` / `demandes_public` (aucune donnée personnelle exposée).

Pour les couvrir : exporter le schéma de `repieces-prod` (`supabase db dump --schema-only`, sans données) dans `supabase/`, puis tester sur une base locale (`supabase start`) avec deux comptes.
