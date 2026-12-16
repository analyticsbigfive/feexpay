-- ---------------------------------------------------------------------------
-- Limitation de fréquence des routes d'authentification admin
--
-- Le 14 décembre 2026, des demandes répétées sur POST /api/admin/auth/reset ont envoyé
-- plusieurs emails « Votre accès à l'administration Radar by FeexPay » à la même adresse
-- en une minute. La route est publique et n'avait aucune limite.
--
-- Une ligne par requête comptée. `bucket` désigne la règle (reset-ip, reset-email…),
-- `cle` ce qui est compté (une IP, une adresse email). Les lignes de plus de 24 heures
-- ne servent plus et sont supprimées au fil de l'eau par l'application.
-- ---------------------------------------------------------------------------

create table if not exists limite_requete (
  id         bigint generated always as identity primary key,
  bucket     text not null,
  cle        text not null,
  created_at timestamptz not null default now()
);

create index if not exists limite_requete_bucket_cle_idx
  on limite_requete (bucket, cle, created_at desc);

create index if not exists limite_requete_created_idx
  on limite_requete (created_at);

alter table limite_requete enable row level security;
alter table limite_requete force row level security;
revoke all on limite_requete from anon, authenticated;
