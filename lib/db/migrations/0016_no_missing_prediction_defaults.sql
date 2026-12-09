-- Keep the onboarding deadline handling, but never manufacture a score pick.
create or replace function public.fill_missing_predictions(p_tournament_id uuid default null)
returns void language plpgsql security definer set search_path = public as $$
declare v record;
begin
  for v in
    select id, onboarding_closes_at from public.tournaments
    where onboarding_open and onboarding_closes_at is not null
      and onboarding_closes_at <= now()
      and (p_tournament_id is null or id=p_tournament_id)
    for update
  loop
    update public.tournaments set onboarding_open=false,
      onboarding_closed_at=v.onboarding_closes_at where id=v.id;
    update public.scoring_rules set ranking_locks_at=v.onboarding_closes_at
      where tournament_id=v.id;
    update public.bonus_categories set locks_at=v.onboarding_closes_at
      where tournament_id=v.id;
    insert into public.system_events(tournament_id,type,payload)
      values(v.id,'onboarding_closed',jsonb_build_object(
        'closed_by','automatic_deadline','closed_at',v.onboarding_closes_at));
  end loop;
end;
$$;
revoke all on function public.fill_missing_predictions(uuid) from public, anon, authenticated;
grant execute on function public.fill_missing_predictions(uuid) to service_role;
--> statement-breakpoint
-- Remove only system-created guesses. A user-entered 0-0 has is_default=false.
create temporary table removed_default_tournaments on commit drop as
  select distinct m.tournament_id from public.match_predictions mp
  join public.matches m on m.id=mp.match_id where mp.is_default;
delete from public.match_predictions where is_default;
--> statement-breakpoint
-- The leaderboard reads snapshots, so publish corrected standings immediately.
with points as (
  select p.tournament_id, p.id as participant_id,
    coalesce((select sum(mp.points_earned) from public.match_predictions mp where mp.participant_id=p.id),0)::int as match_points,
    coalesce((select sum(gp.points_earned) from public.group_predictions gp where gp.participant_id=p.id),0)::int as group_ranking_points,
    coalesce((select sum(bp.points_earned) from public.bonus_predictions bp where bp.participant_id=p.id),0)::int as bonus_points
  from public.participants p
  join removed_default_tournaments t on t.tournament_id=p.tournament_id
), totals as (
  select *, match_points+group_ranking_points+bonus_points as total_points from points
)
insert into public.leaderboard_snapshots
  (tournament_id,participant_id,rank,total_points,match_points,group_ranking_points,bonus_points)
select tournament_id,participant_id,
  rank() over (partition by tournament_id order by total_points desc)::int,
  total_points,match_points,group_ranking_points,bonus_points
from totals;
