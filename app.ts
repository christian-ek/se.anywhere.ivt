import Homey from 'homey';

class IVTApp extends Homey.App {

  override async onInit() {
    this.log('IVT Anywhere app has been initialized');
  }

}

export = IVTApp;
