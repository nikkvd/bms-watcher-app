import type { VenueShowtime, Watch } from "../types.js";

export interface MatchResult {
  matched: boolean;
  matchedTheatre: string;
  matchedShowtimes: string[];
}

export function matchWatchAgainstVenues(
  watch: Pick<Watch, "theatreQuery" | "showtimeQuery">,
  venues: VenueShowtime[]
): MatchResult {
  const theatreQ = watch.theatreQuery.trim().toLowerCase();
  const timeQ = (watch.showtimeQuery || "").trim().toLowerCase();

  if (!theatreQ) {
    return { matched: false, matchedTheatre: "", matchedShowtimes: [] };
  }

  for (const venue of venues) {
    if (venue.showtimes.length === 0) continue;

    const theatreMatches = venue.theatre.toLowerCase().includes(theatreQ);
    if (!theatreMatches) continue;

    if (!timeQ) {
      return {
        matched: true,
        matchedTheatre: venue.theatre,
        matchedShowtimes: venue.showtimes
      };
    }

    const matchingTimes = venue.showtimes.filter((t) => t.toLowerCase().includes(timeQ));
    if (matchingTimes.length > 0) {
      return {
        matched: true,
        matchedTheatre: venue.theatre,
        matchedShowtimes: matchingTimes
      };
    }

    if (venue.rawText.toLowerCase().includes(timeQ)) {
      return {
        matched: true,
        matchedTheatre: venue.theatre,
        matchedShowtimes: venue.showtimes
      };
    }
  }

  return { matched: false, matchedTheatre: "", matchedShowtimes: [] };
}
