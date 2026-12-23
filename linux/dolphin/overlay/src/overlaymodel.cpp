#include "overlaymodel.h"

#include "emblems.h"
#include "logging.h"
#include "paths.h"

#include <QDir>
#include <QJsonArray>
#include <QJsonObject>
#include <QPointer>
#include <algorithm>

namespace {

// top with a trailing '/', for prefix tests
QString prefixOf(const QString &top) { return top.endsWith(QLatin1Char('/')) ? top : top + QLatin1Char('/'); }

// Whether path is top or inside it (prefix is prefixOf(top))
bool within(const QString &path, const QString &top, const QString &prefix) { return path == top || path.startsWith(prefix); }

QString parentOf(const QString &cleanPath) {
    const qsizetype slash = cleanPath.lastIndexOf(QLatin1Char('/'));
    return slash <= 0 ? QStringLiteral("/") : cleanPath.left(slash);
}

QString pathOf(const QString &folder, const QString &name) { return prefixOf(folder) + name; }

QStringList listOf(const QString &emblem) { return emblem.isEmpty() ? QStringList() : QStringList{emblem}; }

template <typename Hash>
void addWithin(QSet<QString> &out, const Hash &hash, const QString &top, const QString &prefix) {
    for (auto it = hash.keyBegin(); it != hash.keyEnd(); ++it)
        if (within(*it, top, prefix)) out.insert(*it);
}

}  // namespace

OverlayModel::OverlayModel(DaemonClient *client, Timings timings, QObject *parent)
    : QObject(parent), m_client(client), m_t(std::move(timings)), m_rootDelay(m_t.rootRetryMs) {
    m_rootRetry.setSingleShot(true);
    connect(&m_rootRetry, &QTimer::timeout, this, [this] {
        // Items elsewhere only wait to hear which folders are shown, not for the drive to be mounted
        if (m_rootKnown ? !m_tracked.isEmpty() && (m_hidden || m_virtual) : anyAsked()) askRoot();
    });
    connect(m_client, &DaemonClient::changed, this, &OverlayModel::onChanged);
    connect(m_client, &DaemonClient::reset, this, &OverlayModel::onReset);
    connect(m_client, &DaemonClient::streamUp, this, &OverlayModel::onStreamUp);
}

QStringList OverlayModel::overlaysFor(const QString &localPath) {
    if (!m_rootKnown) {
        // Followed from now, so that it gets its emblem once the root is known
        if (const auto split = splitInDrive(QStringLiteral("/"), localPath)) track(split->parent, split->name, QString());
        askRoot();
        return {};
    }
    auto split = splitInDrive(m_syncDir, localPath);
    const bool ofDrive = split.has_value();
    for (auto backup = m_backups.cbegin(); !split && backup != m_backups.cend(); ++backup) split = splitInDrive(backup->dir, localPath);
    if (!split) {
        rememberElsewhere(localPath);
        return {};
    }
    const QString &folder = split->parent;
    const QString &name = split->name;
    if (ofDrive && m_hidden) {
        track(folder, name, QString());
        askRoot();  // mounting sends no event: the root is checked again
        return {};
    }
    if (ofDrive && m_virtual) askRoot();  // ejecting sends no event either: the root is checked again every rootRetryMs
    QString emblem;
    bool fresh = false;
    const auto entry = m_cache.find(folder);
    if (entry != m_cache.end()) {
        entry->used = ++m_tick;
        emblem = entry->emblems.value(name);
        fresh = entry->fresh && (m_streamUp || !entry->fetchedAt.hasExpired(m_t.staleMs));
    }
    track(folder, name, emblem);
    if (!fresh) {
        fetch(folder);
        const auto pending = m_pending.find(folder);
        if (pending != m_pending.end()) pending->waiting.insert(name);
    }
    return listOf(emblem);
}

// --- the root ---

void OverlayModel::askRoot() {
    if (m_rootAsking || m_rootRetry.isActive()) return;
    m_rootAsking = true;
    m_client->get("/fm/root", [self = QPointer<OverlayModel>(this), generation = m_generation](std::optional<QJsonDocument> body, int status) {
        if (self) self->onRoot(generation, body, status);
    });
}

void OverlayModel::onRoot(quint64 generation, const std::optional<QJsonDocument> &body, int status) {
    m_rootAsking = false;
    if (generation != m_generation) {  // a reset came meanwhile: this answer may be older than it
        if (anyAsked()) askRoot();
        return;
    }
    const QJsonObject root = body && status == 200 ? body->object() : QJsonObject();
    const QString syncDir = root.value(QStringLiteral("syncDir")).toString();
    if (!QDir::isAbsolutePath(syncDir)) {
        qCDebug(overlayLog) << "No sync folder from the daemon (status" << status << "); asking again later";
        m_rootRetry.start(m_rootDelay);
        m_rootDelay = std::min(m_rootDelay * 2, std::max(kRootRetryMaxMs, m_t.rootRetryMs));
        return;
    }
    m_rootDelay = m_t.rootRetryMs;
    const QString clean = QDir::cleanPath(syncDir);
    const bool isVirtual = root.value(QStringLiteral("mode")).toString() == QLatin1String("virtual");
    const bool hidden = isVirtual && !root.value(QStringLiteral("mounted")).toBool();
    if (isVirtual) m_rootRetry.start(m_t.rootRetryMs);
    m_virtual = isVirtual;
    QList<Top> backups;
    const QJsonArray named = root.value(QStringLiteral("backups")).toArray();
    for (const QJsonValue &value : named) {
        const QString dir = value.toString();
        if (QDir::isAbsolutePath(dir)) backups << Top{QDir::cleanPath(dir), prefixOf(QDir::cleanPath(dir))};
    }
    if (m_rootKnown && clean == m_syncDir && hidden == m_hidden && backups == m_backups) return;
    qCDebug(overlayLog) << "The drive is at" << clean << (hidden ? "(not mounted)" : "");
    m_rootKnown = true;
    m_syncDir = clean;
    m_drivePrefix = prefixOf(clean);
    m_hidden = hidden;
    m_backups = backups;
    m_cache.clear();
    if (hidden) {  // answers still on their way are from when it was mounted
        ++m_generation;
        for (const QString &queued : m_queue) m_pending.remove(queued);
        m_queue.clear();
    }
    trackShownNow();
    refreshTracked();
}

bool OverlayModel::inDrive(const QString &folder) const { return within(folder, m_syncDir, m_drivePrefix); }

bool OverlayModel::inBackup(const QString &folder) const {
    return std::any_of(m_backups.cbegin(), m_backups.cend(), [&](const Top &backup) { return within(folder, backup.dir, backup.prefix); });
}

void OverlayModel::rememberElsewhere(const QString &path) {
    if (!QDir::isAbsolutePath(path) || m_elsewhere.contains(path)) return;
    m_elsewhere.insert(path);
    m_elsewhereAge.push_back(path);
    if (m_elsewhereAge.size() <= static_cast<size_t>(kElsewhereLimit)) return;
    m_elsewhere.remove(m_elsewhereAge.front());
    m_elsewhereAge.pop_front();
}

// Follows the items asked about before the folder they are in was one shown
void OverlayModel::trackShownNow() {
    std::deque<QString> left;
    for (const QString &path : m_elsewhereAge) {
        const auto split = splitInDrive(QStringLiteral("/"), path);
        if (split && (inDrive(split->parent) || inBackup(split->parent))) {
            m_elsewhere.remove(path);
            track(split->parent, split->name, QString());
        } else {
            left.push_back(path);
        }
    }
    m_elsewhereAge.swap(left);
}

// Brings the items Dolphin asked about in line with a new root: those outside it and the backed-up folders lose their
// emblem and stop being followed, the others are fetched again (or lose their emblem while the drive isn't mounted)
void OverlayModel::refreshTracked() {
    QList<Emit> emits;
    QStringList toFetch;
    for (auto folder = m_tracked.begin(); folder != m_tracked.end();) {
        const bool shown = shows(folder.key());
        if (!shown) takeAway(folder.key(), *folder, emits);
        if (!shown && !inDrive(folder.key())) {
            for (auto item = folder->begin(); item != folder->end(); ++item) {
                m_ages.erase(item->age);
                rememberElsewhere(pathOf(folder.key(), item.key()));
            }
            folder = m_tracked.erase(folder);
            continue;
        }
        if (shown) toFetch << folder.key();
        ++folder;
    }
    for (const QString &folder : std::as_const(toFetch)) fetch(folder);
    for (const Emit &e : std::as_const(emits)) Q_EMIT overlaysChanged(e.path, e.overlays);
}

// --- items ---

// Follows the item, as the most recently asked, and records what Dolphin was given for it
void OverlayModel::track(const QString &folder, const QString &name, const QString &emblem) {
    QHash<QString, Item> &items = m_tracked[folder];
    const auto item = items.find(name);
    if (item != items.end()) {
        if (item->emblem != emblem) {
            item->emblem = emblem;
            item->dirty = true;
        }
        m_ages.splice(m_ages.end(), m_ages, item->age);
        return;
    }
    m_ages.emplace_back(folder, name);
    items.insert(name, Item{emblem, false, std::prev(m_ages.end())});
    if (m_ages.size() > static_cast<size_t>(kTrackLimit)) forgetOldest();
}

void OverlayModel::forgetOldest() {
    const auto [folder, name] = m_ages.front();
    m_ages.pop_front();
    const auto items = m_tracked.find(folder);
    if (items == m_tracked.end()) return;
    items->remove(name);
    if (items->isEmpty()) m_tracked.erase(items);
}

// The emits that leave no view of these items with an emblem
void OverlayModel::takeAway(const QString &folder, QHash<QString, Item> &items, QList<Emit> &emits) {
    for (auto item = items.begin(); item != items.end(); ++item) {
        if (item->emblem.isEmpty() && !item->dirty) continue;
        item->emblem.clear();
        item->dirty = false;
        emits << Emit{pathOf(folder, item.key()), {}};
    }
}

// --- folder states ---

void OverlayModel::fetch(const QString &folder) {
    if (!shows(folder) || m_pending.contains(folder)) return;
    m_pending.insert(folder, Pending{});
    m_queue.push_back(folder);
    startQueued();
}

void OverlayModel::startQueued() {
    while (m_running < kMaxRequests && !m_queue.empty()) {
        const QString folder = m_queue.front();
        m_queue.pop_front();
        Pending &pending = m_pending[folder];
        pending.started = true;
        pending.generation = m_generation;
        ++m_running;
        m_client->get(statesQuery(folder), [self = QPointer<OverlayModel>(this), folder](std::optional<QJsonDocument> body, int status) {
            if (self) self->onStates(folder, body, status);
        });
    }
}

void OverlayModel::onStates(const QString &folder, const std::optional<QJsonDocument> &body, int status) {
    --m_running;
    const Pending pending = m_pending.take(folder);
    QList<Emit> emits;
    if (pending.generation != m_generation) {
        // A reset came while it was out: the answer may be older than it, so the folder is fetched again
        if (m_tracked.contains(folder)) fetch(folder);
    } else if (!body || status != 200 || !body->isObject()) {
        // The daemon couldn't say: no emblem rather than an old one
        qCDebug(overlayLog) << "No states for" << folder << "(status" << status << ")";
        m_cache.remove(folder);
        apply(folder, {}, pending.waiting, emits);
    } else {
        QHash<QString, QString> emblems;
        const QJsonObject children = body->object().value(QStringLiteral("children")).toObject();
        for (auto it = children.begin(); it != children.end(); ++it) {
            const QString emblem = emblemFor(it.value());
            if (!emblem.isEmpty()) emblems.insert(it.key(), emblem);
        }
        // An answer a change may have overtaken is shown, but not kept as fresh: the folder is fetched again
        store(folder, emblems, !pending.outdated);
        if (pending.outdated) fetch(folder);
        apply(folder, emblems, pending.waiting, emits);
    }
    startQueued();
    // Last, with everything in place: Dolphin asks for the item's overlays again from inside the signal
    for (const Emit &e : std::as_const(emits)) Q_EMIT overlaysChanged(e.path, e.overlays);
}

void OverlayModel::store(const QString &folder, const QHash<QString, QString> &emblems, bool fresh) {
    Folder &entry = m_cache[folder];
    entry.emblems = emblems;
    entry.fetchedAt.start();
    entry.fresh = fresh;
    entry.used = ++m_tick;
    if (m_cache.size() <= kCacheFolders) return;
    auto oldest = m_cache.begin();
    for (auto it = m_cache.begin(); it != m_cache.end(); ++it)
        if (it->used < oldest->used) oldest = it;
    m_cache.erase(oldest);
}

// The emits for the folder's items whose emblem isn't what every view was last given, and for those that waited for
// this answer but dropped out of tracking meanwhile (what they were given is no longer known)
void OverlayModel::apply(const QString &folder, const QHash<QString, QString> &emblems, const QSet<QString> &waiting, QList<Emit> &emits) {
    const auto items = m_tracked.find(folder);
    if (items != m_tracked.end()) {
        for (auto item = items->begin(); item != items->end(); ++item) {
            const QString emblem = emblems.value(item.key());
            if (emblem == item->emblem && !item->dirty) continue;
            item->emblem = emblem;
            item->dirty = false;
            emits << Emit{pathOf(folder, item.key()), listOf(emblem)};
        }
    }
    for (const QString &name : waiting) {
        if (items != m_tracked.end() && items->contains(name)) continue;  // handled above
        emits << Emit{pathOf(folder, name), listOf(emblems.value(name))};
    }
}

// --- live updates ---

void OverlayModel::onChanged(const QStringList &paths, const QStringList &subtrees) {
    QSet<QString> folders;  // whose states may be different now
    for (const QString &path : paths) {
        if (!QDir::isAbsolutePath(path)) continue;
        const QString clean = QDir::cleanPath(path);
        folders << clean << parentOf(clean);
    }
    for (const QString &top : subtrees) {
        if (!QDir::isAbsolutePath(top)) continue;
        const QString clean = QDir::cleanPath(top);
        const QString prefix = prefixOf(clean);
        folders << parentOf(clean);
        addWithin(folders, m_cache, clean, prefix);
        addWithin(folders, m_tracked, clean, prefix);
        addWithin(folders, m_pending, clean, prefix);
    }
    for (const QString &folder : std::as_const(folders)) {
        m_cache.remove(folder);
        const auto pending = m_pending.find(folder);
        if (pending != m_pending.end() && pending->started) pending->outdated = true;  // fetched again when it answers
    }
    for (const QString &folder : std::as_const(folders))
        if (m_tracked.contains(folder)) fetch(folder);
}

void OverlayModel::onReset() {
    ++m_generation;
    m_rootKnown = false;
    m_virtual = false;
    m_hidden = false;
    m_rootDelay = m_t.rootRetryMs;
    m_syncDir.clear();
    m_drivePrefix.clear();
    m_backups.clear();
    m_rootRetry.stop();
    m_cache.clear();
    for (const QString &folder : m_queue) m_pending.remove(folder);
    m_queue.clear();
    if (anyAsked()) askRoot();  // then the items are fetched again
}

// A stream that was up and is lost means the daemon is down (or can't be heard): items show no emblem, later asks fetch
// again (and give nothing while it is away), and the hello of the next stream brings the emblems back
void OverlayModel::onStreamUp(bool up) {
    m_streamUp = up;
    if (up) return;
    m_cache.clear();
    QList<Emit> emits;
    for (auto folder = m_tracked.begin(); folder != m_tracked.end(); ++folder) takeAway(folder.key(), *folder, emits);
    for (const Emit &e : std::as_const(emits)) Q_EMIT overlaysChanged(e.path, e.overlays);
}
