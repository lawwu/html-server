# Notifications

The bell at the top right, shown when you're signed in, lists what other people did that
concerns you, newest first. The number on it is how many you haven't read. Only you see
your notifications, and you're never told of what you did yourself.

| You hear when someone | Who is told |
| --- | --- |
| Invites you to a private page, or changes your role on it | The person invited |
| Comments on a page | Its owner |
| Replies to a comment | The page's owner and everyone else in the thread |
| Resolves a comment | Whoever wrote it |
| Publishes a new version | The page's owner and, while the page is private, everyone [invited](collaborators.md) to it |
| Proposes an update to a [maintained page](living-artifacts.md) | Its owner |
| Adds you to a [team](teams.md), or changes your role in it | The person added |

New versions of a page replace each other while unread, so an agent that publishes ten
times leaves one notification, of the latest. Team members aren't told of each other's
versions, only a page's owner is.

## Read and unread

Opening the bell leaves everything as it was. Following a notification marks it read, and
the dot beside each one marks it read or unread. **Mark all as read** covers the whole
history, including what is further down than the list shows. **Unread** hides the rest.

The count is checked when a page opens and when you come back to its tab. Rendered Markdown
notes and notebooks are sandboxed from your sign-in, so the bell isn't on those pages.

## What is kept

The server keeps your newest 500. A notification goes when its page is purged, its comment
is deleted, or the invitation or team membership it tells of ends. If you can no longer
read a page, its notifications are hidden and not counted. They come back if your access does.

There is no email. For a channel that hears of what happens on the whole site, an admin can
add a [webhook](operations.md).

## HTTP API

```sh
curl -H "Authorization: Bearer $TOKEN" "$SERVER/api/notifications?unread=1"
curl -X POST -H "Authorization: Bearer $TOKEN" -d '{"ids":[12]}' "$SERVER/api/notifications/read"
```

`GET /api/notifications` answers `{unread, notifications, next_before}`. Pass `next_before`
as `?before=` for older ones, and `?limit=0` for the count alone. `POST
/api/notifications/read` takes `ids`, or `through` for everything up to one id, and
`"read": false` to mark them unread.
