-- Keep the editable Previously Worked profile flag aligned with stored work.
-- Historical works count as prior work unless they were cancelled or rejected.

create or replace function public.refresh_creator_profile_relationship_status(p_creator_profile_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  has_current_work boolean;
  has_prior_work boolean;
begin
  select exists (
    select 1
    from public.creator_works work
    left join public.creator_work_content_status content
      on content.creator_work_id = work.id
    where work.creator_profile_id = p_creator_profile_id
      and not work.is_historical
      and work.archived_at is null
      and (
        coalesce(work.work_status, 'not_started') not in ('payment_complete', 'content_complete', 'cancelled', 'rejected')
        or (work.work_status = 'payment_complete'
          and content.content_status is not null
          and content.content_status <> 'content_complete')
        or (work.work_status = 'content_complete'
          and case
            when work.creator_settlement_status in ('unpaid', 'partially_paid', 'fully_paid')
              then work.creator_settlement_status <> 'fully_paid'
            else nullif(work.work_data ->> 'payment_done_at', '') is null
          end)
      )
  ) into has_current_work;

  select exists (
    select 1 from public.creator_works work
    where work.creator_profile_id = p_creator_profile_id
      and work.work_status not in ('cancelled', 'rejected')
  ) into has_prior_work;

  update public.creator_profiles profile
  set previously_worked = coalesce(profile.previously_worked, false) or has_prior_work,
      relationship_status = case
        when has_current_work then 'currently_working'
        when has_prior_work or profile.previously_worked then 'previously_worked'
        else 'not_worked_yet'
      end,
      updated_at = now()
  where profile.id = p_creator_profile_id
    and profile.merged_into_creator_profile_id is null
    and (
      profile.relationship_status is distinct from case
        when has_current_work then 'currently_working'
        when has_prior_work or profile.previously_worked then 'previously_worked'
        else 'not_worked_yet'
      end
      or (has_prior_work and not coalesce(profile.previously_worked, false))
    );
end;
$$;

update public.creator_profiles profile
set previously_worked = true,
    updated_at = now()
where not coalesce(profile.previously_worked, false)
  and profile.merged_into_creator_profile_id is null
  and exists (
    select 1
    from public.creator_works work
    where work.creator_profile_id = profile.id
      and work.work_status not in ('cancelled', 'rejected')
  );
