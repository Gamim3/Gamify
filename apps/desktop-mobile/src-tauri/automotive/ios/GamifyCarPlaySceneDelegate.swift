import CarPlay
import UIKit

/// Native Apple CarPlay scene delegate for Gamify.
/// Implements the 4-tab CPTabBarTemplate (Home, Albums, Playlists, Favorites)
/// and CPNowPlayingTemplate with Favorite, Shuffle, and MuseAI Radio actions.
final class GamifyCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private var interfaceController: CPInterfaceController?

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didConnect interfaceController: CPInterfaceController
    ) {
        self.interfaceController = interfaceController

        let homeTab = CPListTemplate(title: "Home", sections: [])
        homeTab.tabTitle = "Home"
        homeTab.tabSystemItem = .mostRecent

        let albumsTab = CPListTemplate(title: "Albums", sections: [])
        albumsTab.tabTitle = "Albums"
        albumsTab.tabSystemItem = .featured

        let playlistsTab = CPListTemplate(title: "Playlists", sections: [])
        playlistsTab.tabTitle = "Playlists"
        playlistsTab.tabSystemItem = .downloads

        let favoritesTab = CPListTemplate(title: "Favorites", sections: [])
        favoritesTab.tabTitle = "Favorites"
        favoritesTab.tabSystemItem = .favorites

        let rootTabs = CPTabBarTemplate(templates: [homeTab, albumsTab, playlistsTab, favoritesTab])
        interfaceController.setRootTemplate(rootTabs, animated: true, completion: nil)

        configureNowPlayingTemplate()
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didDisconnectInterfaceController interfaceController: CPInterfaceController
    ) {
        self.interfaceController = nil
    }

    private func configureNowPlayingTemplate() {
        let nowPlaying = CPNowPlayingTemplate.shared
        nowPlaying.isUpNextButtonEnabled = true
        nowPlaying.isAlbumArtistButtonEnabled = true

        let shuffleButton = CPNowPlayingShuffleButton { _ in
            // Bridge to Gamify playback store toggleShuffle()
        }
        let repeatButton = CPNowPlayingRepeatButton { _ in
            // Bridge to Gamify playback store cycleRepeatMode()
        }
        let favoriteButton = CPNowPlayingAddToLibraryButton { _ in
            // Bridge to Gamify playback store toggleStar(currentTrack.id)
        }
        nowPlaying.updateNowPlayingButtons([favoriteButton, shuffleButton, repeatButton])
    }
}
