// What Dolphin shows over each item: the folder states cache, the items it asked about, and the daemon's live updates.
#pragma once

#include "daemonclient.h"

#include <QElapsedTimer>
#include <QHash>
#include <QJsonDocument>
#include <QObject>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QTimer>
#include <deque>
#include <list>
#include <optional>
#include <utility>

class OverlayModel : public QObject {
    Q_OBJECT
public:
    static constexpr int kCacheFolders = 256;   // folders whose states are kept, least recently used first out
    static constexpr int kTrackLimit = 20000;   // items kept current, least recently asked first out
    static constexpr int kElsewhereLimit = 2000;  // items outside every folder shown, first asked first out
    static constexpr int kRootRetryMaxMs = 60000;  // the longest wait between root asks while the daemon is away
    static constexpr int kMaxRequests = 8;      // states requests out at once (each is a socket in Dolphin's process)

    OverlayModel(DaemonClient *client, Timings timings, QObject *parent = nullptr);

    // The emblems of the item at an absolute local path, from memory only. When they aren't known yet it answers with
    // what it has (nothing, or a stale emblem), asks the daemon, and emits overlaysChanged once they change.
    QStringList overlaysFor(const QString &localPath);

Q_SIGNALS:
    void overlaysChanged(const QString &localPath, const QStringList &overlays);

private:
    using Age = std::list<std::pair<QString, QString>>;  // tracked items as (folder, name), least recently asked first

    struct Folder {
        QHash<QString, QString> emblems;  // child name -> emblem; children without one are left out
        QElapsedTimer fetchedAt;
        bool fresh = true;  // false for an answer a change may have overtaken: shown until the next one comes
        quint64 used = 0;   // when last read, for least recently used first out
    };
    // An item Dolphin asked about. One plugin serves all of Dolphin's views (tabs, split panes, the Folders panel), and
    // each asks on its own, so the views may have been given different emblems: then the next answer goes to all.
    struct Item {
        QString emblem;      // what Dolphin was last given
        bool dirty = false;  // a view was given something else since the last emit
        Age::iterator age;
    };
    struct Pending {
        bool started = false;
        quint64 generation = 0;   // m_generation when the request went out
        bool outdated = false;    // a change covered the folder while the request was out
        QSet<QString> waiting;    // items asked meanwhile: those no longer tracked when it answers are told anyway
    };
    struct Emit {
        QString path;
        QStringList overlays;
    };

    struct Top {
        QString dir;
        QString prefix;  // dir with a trailing '/'
        bool operator==(const Top &other) const { return dir == other.dir; }
    };

    bool inDrive(const QString &folder) const;
    bool inBackup(const QString &folder) const;
    // Whether the daemon has states for the folder: in the drive while it can be seen, or in a backed-up folder
    bool shows(const QString &folder) const { return m_rootKnown && ((!m_hidden && inDrive(folder)) || inBackup(folder)); }
    bool anyAsked() const { return !m_tracked.isEmpty() || !m_elsewhere.isEmpty(); }
    void rememberElsewhere(const QString &path);
    void trackShownNow();
    void askRoot();
    void onRoot(quint64 generation, const std::optional<QJsonDocument> &body, int status);
    void refreshTracked();
    void track(const QString &folder, const QString &name, const QString &emblem);
    void forgetOldest();
    static void takeAway(const QString &folder, QHash<QString, Item> &items, QList<Emit> &emits);
    void fetch(const QString &folder);
    void startQueued();
    void onStates(const QString &folder, const std::optional<QJsonDocument> &body, int status);
    void store(const QString &folder, const QHash<QString, QString> &emblems, bool fresh);
    void apply(const QString &folder, const QHash<QString, QString> &emblems, const QSet<QString> &waiting, QList<Emit> &emits);
    void onChanged(const QStringList &paths, const QStringList &subtrees);
    void onReset();
    void onStreamUp(bool up);

    DaemonClient *m_client;
    Timings m_t;
    quint64 m_generation = 1;  // bumped by every reset: answers to requests made before one are old

    bool m_rootKnown = false;
    bool m_virtual = false;  // the drive is a virtual one, mounted or not: ejecting sends no event, so its root is re-checked
    bool m_hidden = false;  // a virtual drive that isn't mounted: what is at its path isn't the drive
    QString m_syncDir;
    QString m_drivePrefix;  // m_syncDir with a trailing '/'
    QList<Top> m_backups;   // the backed-up folders (#514), shown whether the drive is mounted or not
    bool m_rootAsking = false;
    QTimer m_rootRetry;
    int m_rootDelay = 0;  // the wait before the next ask after a failure: rootRetryMs, doubling to kRootRetryMaxMs

    bool m_streamUp = false;

    QHash<QString, Folder> m_cache;
    quint64 m_tick = 0;

    QHash<QString, Pending> m_pending;  // by folder: at most one request each, out or queued
    std::deque<QString> m_queue;        // pending folders not started yet, oldest first
    int m_running = 0;

    QHash<QString, QHash<QString, Item>> m_tracked;  // folder -> item name -> item
    Age m_ages;

    // Items asked about outside every folder shown: one may be backed up next, with its window open
    std::deque<QString> m_elsewhereAge;
    QSet<QString> m_elsewhere;
};
